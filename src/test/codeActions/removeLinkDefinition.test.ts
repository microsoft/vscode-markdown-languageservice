/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../../config.js';
import { MdRemoveLinkDefinitionCodeActionProvider } from '../../languageFeatures/codeActions/removeLinkDefinition.js';
import { DiagnosticComputer } from '../../languageFeatures/diagnostics.js';
import { MdLinkProvider } from '../../languageFeatures/documentLinks.js';
import { MdTableOfContentsProvider } from '../../tableOfContents.js';
import { InMemoryDocument } from '../../types/inMemoryDocument.js';
import { noopToken } from '../../util/cancellation.js';
import { createNewMarkdownEngine } from '../engine.js';
import { InMemoryWorkspace } from '../inMemoryWorkspace.js';
import { nulLogger } from '../nulLogging.js';
import { applyActionEdit, defaultDiagnosticsOptions, DisposableStore, joinLines, withStore, workspacePath } from '../util.js';

async function getActions(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position): Promise<lsp.CodeAction[]> {
	const workspace = store.add(new InMemoryWorkspace([doc]));
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration({});

	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
	const computer = new DiagnosticComputer(config, workspace, linkProvider, tocProvider, nulLogger);

	const provider = new MdRemoveLinkDefinitionCodeActionProvider();
	return Array.from(
		provider.getActions(doc, lsp.Range.create(pos, pos), lsp.CodeActionContext.create((await computer.compute(doc, defaultDiagnosticsOptions, noopToken)).diagnostics, undefined, undefined))
	);
}


suite('Remove link definition code action', () => {
	test('Should not return code action when not on link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`test`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assert.strictEqual(actions.length, 0);
	}));

	test('Should not return action when not on unused definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`text`,
			``,
			`[def]: http://example.com`,
			``,
			`more text`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assert.strictEqual(actions.length, 0);
	}));

	test('Should return when on unused definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`text`,
			``,
			`[def]: http://example.com`,
			``,
			`more text`,
		));
		const actions = await getActions(store, doc, { line: 2, character: 3 });
		assert.strictEqual(actions.length, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`text`,
			``,
			``,
			`more text`,
		));
	}));

	test('Should remove entire line instead of leaving blank line', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[a]: http://example.com "title"`,
			`[b]: http://example.com/b "title2"`,
			`[c]: http://example.com/c "title3"`,
		));
		const actions = await getActions(store, doc, { line: 1, character: 3 });
		assert.strictEqual(actions.length, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[a]: http://example.com "title"`,
			`[c]: http://example.com/c "title3"`,
		));
	}));

	test('Should remove the entire multiline definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[unused]:',
			'  https://example.com',
			'  "title"',
			'following text',
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assert.strictEqual(actions.length, 1);
		assert.strictEqual(applyActionEdit(doc, actions[0]), 'following text');
	}));

	test('Should remove a continuation title with different blockquote spacing', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'> [ref]: /url',
			'>"title <git+ssh:one>"',
			'> following text',
		));
		const actions = await getActions(store, doc, { line: 0, character: 4 });
		assert.strictEqual(actions.length, 1);
		assert.strictEqual(applyActionEdit(doc, actions[0]), '> following text');
	}));

	test('Should return when on unused definition with title', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`text`,
			``,
			`[def]: http://example.com "title"`,
			``,
			`more text`,
		));
		const actions = await getActions(store, doc, { line: 2, character: 3 });
		assert.strictEqual(actions.length, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`text`,
			``,
			``,
			`more text`,
		));
	}));

	test('Should return action when on duplicate definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`text`,
			``,
			`[def]: http://example.com/first`,
			`[def]: http://example.com/second`,
			``,
			`more text`,
		));
		{
			const actions = await getActions(store, doc, { line: 2, character: 3 });
			assert.strictEqual(actions.length, 1);

			const newContent = applyActionEdit(doc, actions[0]);
			assert.strictEqual(newContent, joinLines(
				`text`,
				``,
				`[def]: http://example.com/second`,
				``,
				`more text`,
			));
		}
		{
			const actions = await getActions(store, doc, { line: 3, character: 3 });
			assert.strictEqual(actions.length, 1);

			const newContent = applyActionEdit(doc, actions[0]);
			assert.strictEqual(newContent, joinLines(
				`text`,
				``,
				`[def]: http://example.com/first`,
				``,
				`more text`,
			));
		}
	}));

	test('Should prefer unused code action if link definition is both unused and duplicated', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`text`,
			``,
			`[def]: http://example.com "title"`,
			`[def]: http://example.com/other "title2"`,
			``,
			`more text`,
		));
		const actions = await getActions(store, doc, { line: 2, character: 3 });
		assert.strictEqual(actions.length, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`text`,
			``,
			`[def]: http://example.com/other "title2"`,
			``,
			`more text`,
		));
	}));
});
