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

	test('Should cancel only the replaced computation and load its replacement lazily', withStore(async (store) => {
		const old = new InMemoryDocument(workspacePath('doc.md'), 'old');
		const other = new InMemoryDocument(workspacePath('other.md'), 'other');
		const workspace = store.add(new InMemoryWorkspace([old, other]));
		const started: string[] = [];
		const cancelled: string[] = [];
		const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, async (doc, token) => {
			started.push(doc.getText());
			return new Promise<string>(resolve => {
				token.onCancellationRequested(() => {
					cancelled.push(doc.getText());
					resolve('cancelled');
				});
				if (doc !== old) {
					resolve(doc.getText());
				}
			});
		}));

		const pending = cache.getForDocs([old, other]);
		workspace.updateDocument(new InMemoryDocument(old.$uri, 'new'));
		assert.deepStrictEqual(cancelled, ['old']);
		assert.deepStrictEqual(started, ['old', 'other']);
		assert.deepStrictEqual(await pending, ['new', 'other']);
		assert.deepStrictEqual(await cache.values(), ['new', 'other']);
		assert.deepStrictEqual(started, ['old', 'other', 'new']);
	}));

	test('Pending readers should use the replacement when cancellation rejects the old computation', withStore(async (store) => {
		const old = new InMemoryDocument(workspacePath('doc.md'), 'old');
		const workspace = store.add(new InMemoryWorkspace([old]));
		let signalStarted!: () => void;
		const started = new Promise<void>(resolve => { signalStarted = resolve; });
		const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, (doc, token) => {
			if (doc !== old) {
				return Promise.resolve(doc.getText());
			}
			return new Promise<string>((_, reject) => {
				token.onCancellationRequested(() => reject(new Error('cancelled')));
				signalStarted();
			});
		}));

		const entries = cache.entries();
		const values = cache.values();
		await started;
		const forDocs = cache.getForDocs([old]);
		workspace.updateDocument(new InMemoryDocument(old.$uri, 'new'));
		assert.deepStrictEqual(await Promise.all([entries, values, forDocs]), [
			[[old.$uri, 'new']], ['new'], ['new'],
		]);
	}));

	test('Pending readers should not wait for a computation that ignores cancellation', withStore(async (store) => {
		const old = new InMemoryDocument(workspacePath('doc.md'), 'old');
		const workspace = store.add(new InMemoryWorkspace([old]));
		const started: string[] = [];
		const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, doc => {
			started.push(doc.getText());
			return doc === old ? new Promise<string>(() => {}) : Promise.resolve(doc.getText());
		}));

		const pending = cache.getForDocs([old]);
		workspace.updateDocument(new InMemoryDocument(old.$uri, 'intermediate'));
		workspace.updateDocument(new InMemoryDocument(old.$uri, 'latest'));
		assert.deepStrictEqual(await pending, ['latest']);
		assert.deepStrictEqual(await cache.values(), ['latest']);
		assert.deepStrictEqual(started, ['old', 'latest']);
	}));

	test('Pending readers should see a failure from the current computation', withStore(async (store) => {
		const old = new InMemoryDocument(workspacePath('doc.md'), 'old');
		const workspace = store.add(new InMemoryWorkspace([old]));
		const failure = new Error('replacement failed');
		const cache = store.add(new MdWorkspaceInfoCache<string>(workspace, doc => {
			return Promise.reject(doc === old ? new Error('superseded') : failure);
		}));

		const pending = cache.getForDocs([old]);
		workspace.updateDocument(new InMemoryDocument(old.$uri, 'new'));
		await assert.rejects(pending, error => error === failure);
		await assert.rejects(cache.values(), error => error === failure);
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
