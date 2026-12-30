/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../config.js';
import { MdDefinitionProvider } from '../languageFeatures/definitions.js';
import { createWorkspaceLinkCache } from '../languageFeatures/documentLinks.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { noopToken } from '../util/cancellation.js';
import { URI } from '../util/vscodeUri.js';
import { IWorkspace } from '../workspace.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { DisposableStore, joinLines, withStore, workspacePath } from './util.js';


function createDefinitionProvider(store: DisposableStore, workspace: IWorkspace) {
	const engine = createNewMarkdownEngine();
	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkCache = store.add(createWorkspaceLinkCache(engine, workspace));
	return new MdDefinitionProvider(getLsConfiguration({}), workspace, tocProvider, linkCache);
}

function getDefinition(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position, workspace: IWorkspace) {
	return createDefinitionProvider(store, workspace).provideDefinition(doc, pos, noopToken);
}

function assertDefinitionsEqual(actualDef: lsp.Definition, ...expectedDefs: { uri: URI; line: number; startCharacter?: number; endCharacter?: number }[]) {
	const actualDefsArr = Array.isArray(actualDef) ? actualDef : [actualDef];

	assert.strictEqual(actualDefsArr.length, expectedDefs.length, `Definition counts should match`);

	for (let i = 0; i < actualDefsArr.length; ++i) {
		const actual = actualDefsArr[i];
		const expected = expectedDefs[i];
		assert.strictEqual(actual.uri.toString(), expected.uri.toString(), `Definition '${i}' has expected document`);
		assert.strictEqual(actual.range.start.line, expected.line, `Definition '${i}' has expected start line`);
		assert.strictEqual(actual.range.end.line, expected.line, `Definition '${i}' has expected end line`);
		if (typeof expected.startCharacter !== 'undefined') {
			assert.strictEqual(actual.range.start.character, expected.startCharacter, `Definition '${i}' has expected start character`);
		}
		if (typeof expected.endCharacter !== 'undefined') {
			assert.strictEqual(actual.range.end.character, expected.endCharacter, `Definition '${i}' has expected end character`);
		}
	}
}

suite('Definitions', () => {
	test('Should select an HTML id inside a Setext heading from the id or its link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'Foo', 'More <span id="anchor"></span>', '===', '', '[jump](#anchor)',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		for (const position of [lsp.Position.create(1, 16), lsp.Position.create(4, 9)]) {
			const defs = await getDefinition(store, doc, position, workspace);
			assertDefinitionsEqual(defs!, { uri: doc.$uri, line: 1, startCharacter: 15, endCharacter: 21 });
		}
	}));

	test('Should fall back to the heading when a reference has no definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# API [v2]', '', '[v2]'));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const defs = await getDefinition(store, doc, { line: 0, character: 8 }, workspace);
		assertDefinitionsEqual(defs!, { uri: doc.$uri, line: 0, startCharacter: 0, endCharacter: 10 });
		assert.strictEqual(await getDefinition(store, doc, { line: 2, character: 2 }, workspace), undefined);
	}));

	test('A loose definition should not take precedence over a heading', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'# See [Guide]', '', '[Guide]', '', 'Paragraph', '[Guide]: /home',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const heading = await getDefinition(store, doc, { line: 0, character: 8 }, workspace);
		assertDefinitionsEqual(heading!, { uri: doc.$uri, line: 0 });
		const body = await getDefinition(store, doc, { line: 2, character: 2 }, workspace);
		assertDefinitionsEqual(body!, { uri: doc.$uri, line: 5 });
	}));

	test('Should follow a link destination inside a Setext heading', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'Foo',
			'[see](#target)',
			'===',
			'',
			'# Target',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const defs = await getDefinition(store, doc, { line: 1, character: 8 }, workspace);
		assertDefinitionsEqual(defs!, { uri: doc.$uri, line: 4 });
	}));

	test('List definitions should remain available after removing a heading reference', withStore(async (store) => {
		const body = joinLines('', '[read][Guide]', '', '- [Guide]: guide.md');
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# [Guide]', body));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		const position = lsp.Position.create(2, 9);
		const provider = createDefinitionProvider(store, workspace);
		assertDefinitionsEqual((await provider.provideDefinition(doc, position, noopToken))!, { uri: doc.$uri, line: 4 });
		workspace.updateDocument(doc.replaceContents(joinLines('# Manual', body)));
		assertDefinitionsEqual((await provider.provideDefinition(doc, position, noopToken))!, { uri: doc.$uri, line: 4 });
		assertDefinitionsEqual((await getDefinition(store, doc, position, workspace))!, { uri: doc.$uri, line: 4 });
	}));

	test('Should select a shadowed HTML id by position but the heading by fragment', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('Foo', '<span id="foo"></span>', '===', '', '[jump](#foo)'));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		const id = await getDefinition(store, doc, lsp.Position.create(1, 11), workspace);
		assertDefinitionsEqual(id!, { uri: doc.$uri, line: 1, startCharacter: 10, endCharacter: 13 });
		const heading = await getDefinition(store, doc, lsp.Position.create(4, 9), workspace);
		assert.deepStrictEqual(heading, lsp.Location.create(doc.uri, lsp.Range.create(0, 0, 1, 22)));
	}));

	test('Should not return definition when on link text', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[ref](#abc)`,
			`[ref]: http://example.com`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const defs = await getDefinition(store, doc, { line: 0, character: 1 }, workspace);
		assert.deepStrictEqual(defs, undefined);
	}));

	test('Should find definition links within file from link', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`[link 1][abc]`, // trigger here
			``,
			`[abc]: https://example.com`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const defs = await getDefinition(store, doc, { line: 0, character: 12 }, workspace);
		assertDefinitionsEqual(defs!,
			{ uri: docUri, line: 2 },
		);
	}));

	test('Should find the first matching label without composing Unicode accents', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`[link][cafe\u0301 STRASSE]`,
			``,
			`[caf\u00e9 STRASSE]: https://example.com/1`,
			`[cafe\u0301  stra\u00dfe]: https://example.com/2`,
			`[cafe\u0301 STRASSE]: https://example.com/3`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const defs = await getDefinition(store, doc, { line: 0, character: 8 }, workspace);
		assertDefinitionsEqual(defs!, { uri: docUri, line: 3 });
	}));

	test('Should preserve leading and trailing non-breaking spaces in reference labels', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const references = [
			`[link][\u00a0foo]`, `[\u00a0foo]`, `[\u00a0foo][]`,
			`[link][foo\u00a0]`, `[foo\u00a0]`, `[foo\u00a0][]`,
		];
		const doc = new InMemoryDocument(docUri, joinLines(
			...references,
			``,
			`[foo]: https://example.com/plain`,
			`[\u00a0foo]: https://example.com/leading`,
			`[foo\u00a0]: https://example.com/trailing`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		for (const [line, reference] of references.entries()) {
			const defs = await getDefinition(store, doc, { line, character: reference.indexOf('foo') }, workspace);
			assertDefinitionsEqual(defs!, { uri: docUri, line: line < 3 ? 8 : 9 });
		}
	}));

	test('Should find definition links using shorthand', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`[ref]`, // trigger 1
			``,
			`[yes][ref]`, // trigger 2
			``,
			`[ref]: /Hello.md` // trigger 3
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		{
			const defs = await getDefinition(store, doc, { line: 0, character: 2 }, workspace);
			assertDefinitionsEqual(defs!,
				{ uri: docUri, line: 4 },
			);
		}
		{
			const defs = await getDefinition(store, doc, { line: 2, character: 7 }, workspace);
			assertDefinitionsEqual(defs!,
				{ uri: docUri, line: 4 },
			);
		}
		{
			const defs = await getDefinition(store, doc, { line: 4, character: 2 }, workspace);
			assertDefinitionsEqual(defs!,
				{ uri: docUri, line: 4 },
			);
		}
	}));

	test('Should find definition links within file from definition', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`[link 1][abc]`,
			``,
			`[abc]: https://example.com`, // trigger here
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const defs = await getDefinition(store, doc, { line: 2, character: 3 }, workspace);
		assertDefinitionsEqual(defs!,
			{ uri: docUri, line: 2 },
		);
	}));

	test('Should not find definition links across files', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`[link 1][abc]`,
			``,
			`[abc]: https://example.com`,
		));
		const workspace = store.add(new InMemoryWorkspace([
			doc,
			new InMemoryDocument(workspacePath('other.md'), joinLines(
				`[link 1][abc]`,
				``,
				`[abc]: https://example.com?bad`
			))
		]));

		const defs = await getDefinition(store, doc, { line: 0, character: 12 }, workspace);
		assertDefinitionsEqual(defs!,
			{ uri: docUri, line: 2 },
		);
	}));

	test('Should support going to header from link', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`# Header`,
			`[text](#header)`,
			`[ref]: #header`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		{
			const defs = await getDefinition(store, doc, { line: 1, character: 8 }, workspace);
			assertDefinitionsEqual(defs!,
				{ uri: docUri, line: 0 },
			);
		}
		{
			const defs = await getDefinition(store, doc, { line: 2, character: 8 }, workspace);
			assertDefinitionsEqual(defs!,
				{ uri: docUri, line: 0 },
			);
		}
	}));

	test('Should support going to header across files', withStore(async (store) => {
		const doc1Uri = workspacePath('doc.md');
		const doc1 = new InMemoryDocument(doc1Uri, joinLines(
			`# Header`,
		));
		const doc2Uri = workspacePath('doc2.md');
		const doc2 = new InMemoryDocument(doc2Uri, joinLines(
			`[text](doc#header)`,
			`[ref]: doc.md#header`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

		{
			const def = await getDefinition(store, doc2, { line: 0, character: 15 }, workspace);
			assertDefinitionsEqual(def!,
				{ uri: doc1Uri, line: 0 },
			);
		}
		{
			const def = await getDefinition(store, doc2, { line: 1, character: 15 }, workspace);
			assertDefinitionsEqual(def!,
				{ uri: doc1Uri, line: 0 },
			);
		}
	}));

	test('Should not find link definitions across files', withStore(async (store) => {
		const doc1Uri = workspacePath('doc.md');
		const doc1 = new InMemoryDocument(doc1Uri, joinLines(
			`[ref]`,
		));
		const doc2Uri = workspacePath('doc2.md');
		const doc2 = new InMemoryDocument(doc2Uri, joinLines(
			`[ref]: http://example.com`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

		const def = await getDefinition(store, doc1, { line: 0, character: 2 }, workspace);
		assert.strictEqual(def, undefined);
	}));
});
