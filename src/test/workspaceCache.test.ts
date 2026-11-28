/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { MdWorkspaceInfoCache } from '../workspaceCache.js';
import { InMemoryWorkspace } from './inMemoryWorkspace.js';
import { joinLines, withStore, workspacePath } from './util.js';


suite('Workspace Cache', () => {

	for (const method of ['entries', 'values', 'getForDocs'] as const) {
		test(`${method} should cancel replaced computations and return the updated value`, withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const original = new InMemoryDocument(uri, 'old');
			const workspace = store.add(new InMemoryWorkspace([original]));
			let didCancel = false;
			let notifyStarted!: () => void;
			let finishOriginal!: (value: string) => void;
			const started = new Promise<void>(resolve => { notifyStarted = resolve; });
			const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, (document, token) => {
				if (document.getText() !== 'old') {
					return Promise.resolve(document.getText());
				}
				return new Promise<string>(resolve => {
					finishOriginal = resolve;
					store.add(token.onCancellationRequested(() => {
						didCancel = true;
						resolve('cancelled');
					}));
					notifyStarted();
				});
			}));
			const read = (document = original) => method === 'getForDocs' ? cache.getForDocs([document]) : cache[method]();
			const pending = read();
			await started;
			try {
				const updated = new InMemoryDocument(uri, 'new');
				workspace.updateDocument(updated);
				assert.strictEqual(didCancel, true);
				assert.deepStrictEqual(await pending, method === 'entries' ? [[uri, 'cancelled']] : ['cancelled']);
				assert.deepStrictEqual(await read(updated), method === 'entries' ? [[uri, 'new']] : ['new']);
			} finally {
				finishOriginal('cleanup');
			}
		}));
	}

	test('Replacing one document should not cancel another document', withStore(async (store) => {
		const first = new InMemoryDocument(workspacePath('first.md'), 'first');
		const second = new InMemoryDocument(workspacePath('second.md'), 'second');
		const workspace = store.add(new InMemoryWorkspace([first, second]));
		const cancelled: string[] = [];
		const computed: string[] = [];
		const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, async (document, token) => {
			const text = document.getText();
			computed.push(text);
			store.add(token.onCancellationRequested(() => cancelled.push(text)));
			return text;
		}));
		assert.deepStrictEqual(await cache.getForDocs([first, second]), ['first', 'second']);
		const updated = new InMemoryDocument(workspacePath('first.md'), 'updated');
		workspace.updateDocument(updated);
		assert.deepStrictEqual(cancelled, ['first']);
		assert.deepStrictEqual(await cache.getForDocs([updated, second]), ['updated', 'second']);
		assert.deepStrictEqual(computed, ['first', 'second', 'updated']);
	}));

	test('Replacing lazy entries should not start their computations', withStore(async (store) => {
		const uri = workspacePath('doc.md');
		const workspace = store.add(new InMemoryWorkspace([]));
		const computed: string[] = [];
		const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, async document => {
			computed.push(document.getText());
			return document.getText();
		}));
		workspace.createDocument(new InMemoryDocument(uri, 'old'));
		const updated = new InMemoryDocument(uri, 'new');
		workspace.updateDocument(updated);
		assert.deepStrictEqual(computed, []);
		assert.deepStrictEqual(await cache.getForDocs([updated]), ['new']);
		assert.deepStrictEqual(await cache.values(), ['new']);
		assert.deepStrictEqual(computed, ['new']);
	}));

	test('Repeated edits and deletion should cancel each replaced entry once', withStore(async (store) => {
		const uri = workspacePath('doc.md');
		const original = new InMemoryDocument(uri, 'original');
		const workspace = store.add(new InMemoryWorkspace([original]));
		const cancelled: string[] = [];
		const cleanup: Array<() => void> = [];
		const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, (document, token) => {
			const text = document.getText();
			return new Promise<string>(resolve => {
				cleanup.push(() => resolve('cleanup'));
				store.add(token.onCancellationRequested(() => {
					cancelled.push(text);
					resolve('cancelled');
				}));
			});
		}));
		try {
			const first = cache.getForDocs([original]);
			const updated = new InMemoryDocument(uri, 'updated');
			workspace.updateDocument(updated);
			const second = cache.getForDocs([updated]);
			const latest = new InMemoryDocument(uri, 'latest');
			workspace.updateDocument(latest);
			const third = cache.getForDocs([latest]);
			workspace.deleteDocument(uri);
			assert.deepStrictEqual(cancelled, ['original', 'updated', 'latest']);
			assert.deepStrictEqual(await first, ['cancelled']);
			assert.deepStrictEqual(await second, ['cancelled']);
			assert.deepStrictEqual(await third, ['cancelled']);
			assert.deepStrictEqual(await cache.entries(), []);
		} finally {
			cleanup.forEach(finish => finish());
		}
	}));

	test('Entries should return basic value', withStore(async (_store) => {
		const uri = workspacePath('doc.md');
		const contents = joinLines(
			`# hello!`
		);
		const doc = new InMemoryDocument(uri, contents);
		const cache = new MdWorkspaceInfoCache<string>(new InMemoryWorkspace([doc]), async doc => doc.getText());

		const entires = await cache.entries();
		assert.deepStrictEqual(entires.length, 1);
		assert.deepStrictEqual(entires[0][0].toString(), uri.toString());
		assert.deepStrictEqual(entires[0][1], contents);
	}));

	test('Entries should update when document changes', withStore(async (_store) => {
		const uri = workspacePath('doc.md');
		const originalContents = joinLines(
			`# hello!`
		);
		const doc = new InMemoryDocument(uri, originalContents);
		const workspace = new InMemoryWorkspace([doc]);
		const cache = new MdWorkspaceInfoCache<string>(workspace, async doc => doc.getText());

		{
			const entires = await cache.entries();
			assert.deepStrictEqual(entires.length, 1);
			assert.deepStrictEqual(entires[0][0].toString(), uri.toString());
			assert.deepStrictEqual(entires[0][1], originalContents);
		}

		const newContents = joinLines(
			`new`
		);
		doc.replaceContents(newContents);
		workspace.updateDocument(doc);

		{
			const entires = await cache.entries();
			assert.deepStrictEqual(entires.length, 1);
			assert.deepStrictEqual(entires[0][0].toString(), uri.toString());
			assert.deepStrictEqual(entires[0][1], newContents);
		}
	}));

	test('GetForDocs should update when document changes', withStore(async (_store) => {
		const uri = workspacePath('doc.md');
		const originalContents = joinLines(
			`# hello!`
		);
		const doc = new InMemoryDocument(uri, originalContents);
		const workspace = new InMemoryWorkspace([doc]);
		const cache = new MdWorkspaceInfoCache<string>(workspace, async doc => doc.getText());

		{
			const values = await cache.getForDocs([doc]);
			assert.deepStrictEqual(values[0], originalContents);
		}

		const newContents = joinLines(
			`new`
		);
		doc.replaceContents(newContents);
		workspace.updateDocument(doc);

		{
			const entires = await cache.entries();
			assert.deepStrictEqual(entires.length, 1);
			assert.deepStrictEqual(entires[0][0].toString(), uri.toString());
			assert.deepStrictEqual(entires[0][1], newContents);
		}
	}));

	test('Should cancel computation when document is deleted', withStore(async (_store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, 'abc');
		const workspace = new InMemoryWorkspace([doc]);

		let didCancel = false;
		const cache = new MdWorkspaceInfoCache<string>(workspace, (_doc, token) => {
			return new Promise<string>(resolve => token.onCancellationRequested(() => {
				didCancel = true;
				return resolve('cancelled');
			}));
		});

		const req = cache.getForDocs([doc]); // Trigger compute

		// Delete doc should cancel pending compute
		workspace.deleteDocument(docUri);

		assert.deepStrictEqual(await req, ['cancelled']);
		assert.deepStrictEqual(didCancel, true);
	}));
});
