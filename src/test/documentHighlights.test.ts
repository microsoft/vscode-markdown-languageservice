/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../config.js';
import { MdDocumentHighlightProvider } from '../languageFeatures/documentHighlights.js';
import { createWorkspaceLinkCache } from '../languageFeatures/documentLinks.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { noopToken } from '../util/cancellation.js';
import { URI } from '../util/vscodeUri.js';
import { IWorkspace } from '../workspace.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryNotebookWorkspace, InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { assertRangeEqual, DisposableStore, joinLines, withStore, workspacePath } from './util.js';


function getDocumentHighlights(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position, workspace: IWorkspace) {
	const engine = createNewMarkdownEngine();
	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const config = getLsConfiguration({});
	const linkCache = store.add(createWorkspaceLinkCache(engine, workspace));
	const provider = new MdDocumentHighlightProvider(config, workspace, tocProvider, linkCache);
	return provider.getDocumentHighlights(doc, pos, noopToken);
}

function assertHighlightsEqual(actualHighlights: readonly lsp.DocumentHighlight[], ...expectedHighlights: { range: lsp.Range }[]) {
	assert.strictEqual(actualHighlights.length, expectedHighlights.length, 'Highlight counts should match');

	for (let i = 0; i < actualHighlights.length; ++i) {
		const actual = actualHighlights[i];
		const expected = expectedHighlights[i];
		assertRangeEqual(actual.range, expected.range, `Highlight range ${i} should match`);
	}
}

suite('Document highlights', () => {
	test('Line and top-of-file highlights should not load sibling notebook cells', withStore(async (store) => {
		const uri = URI.parse('vscode-notebook-cell:/notes.ipynb');
		const doc = new InMemoryDocument(uri.with({ fragment: 'one' }), joinLines('[a](#L3)', '[b](#3)', '[c](#)', '[d](#target)'));
		const sibling = new InMemoryDocument(uri.with({ fragment: 'two' }), '# Target');
		const workspace = store.add(new InMemoryNotebookWorkspace([doc, sibling]));
		const opened = new Set<string>();
		const open = workspace.openMarkdownDocument.bind(workspace);
		workspace.openMarkdownDocument = uri => {
			opened.add(uri.toString());
			return open(uri);
		};
		for (const line of [0, 2]) {
			const highlights = await getDocumentHighlights(store, doc, { line, character: 5 }, workspace);
			assert.deepStrictEqual(highlights.map(h => doc.getText(h.range)), line === 0 ? ['#L3', '#3'] : ['#']);
		}
		assert.strictEqual(opened.size, 0);
		await getDocumentHighlights(store, doc, { line: 3, character: 6 }, workspace);
		assert.ok(opened.has(sibling.uri));
	}));

	test('Should distinguish an exact file from its Markdown sibling for paths and fragments', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('[one](<a#Foo.Bar>)', '[two](a.md#foobar)', '[three](a#foobar)'));
		const md = new InMemoryDocument(workspacePath('a.md'), '# FooBar');
		const workspace = store.add(new InMemoryWorkspace([doc, md, workspacePath('a')]));
		for (const line of [0, 1, 2]) {
			const highlights = await getDocumentHighlights(store, doc, { line, character: 12 }, workspace);
			assert.deepStrictEqual(highlights.map(h => h.range.start.line), [line]);
		}
		const paths = await getDocumentHighlights(store, doc, { line: 0, character: 7 }, workspace);
		assert.deepStrictEqual(paths.map(h => h.range.start.line), [0, 2]);
	}));

	test('Should keep top-of-file links separate from headings with an empty slug', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), '#\n\n[top](#)');
		const workspace = store.add(new InMemoryWorkspace([doc]));
		for (const pos of [lsp.Position.create(0, 0), lsp.Position.create(2, 7)]) {
			const highlights = await getDocumentHighlights(store, doc, pos, workspace);
			assert.deepStrictEqual(highlights.map(h => h.range.start.line), [pos.line]);
		}
	}));

	test('Should distinguish line jumps from similarly named heading links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# L.3', '', '[heading](<#L.3>)', '[line](#L3)', '[again](#L3)'));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		for (const line of [2, 3]) {
			const highlights = await getDocumentHighlights(store, doc, { line, character: line === 2 ? 13 : 9 }, workspace);
			assert.deepStrictEqual(highlights.map(h => h.range.start.line), line === 2 ? [0, 2] : [3, 4]);
		}
	}));

	test('Should highlight equivalent line ranges only in the same file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'[a](#L3) [b](#l3) [c](#3) [d](#3,1) [e](#L3,2) [f](other.md#3)',
			'[a](#L3-L4) [b](#l3-l4) [c](#3-4) [d](#3,1-4,1) [e](#3-4,2)',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		for (const [line, expected] of [['#L3', '#l3', '#3', '#3,1'], ['#L3-L4', '#l3-l4', '#3-4', '#3,1-4,1']].entries()) {
			const highlights = await getDocumentHighlights(store, doc, { line, character: 6 }, workspace);
			assert.deepStrictEqual(highlights.map(h => doc.getText(h.range)), expected);
		}
	}));

	test('Should highlight the id and not its enclosing reference label or a similar heading', withStore(async (store) => {
		const label = '[Title <span id="foo.bar"></span>]';
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(`# ${label}`, '# FooBar', '', `${label}: guide.md`, '', '[id](<#foo.bar>) [title](#foobar)'));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		for (const pos of [doc.positionAt(doc.getText().indexOf('foo.bar')), lsp.Position.create(5, 9)]) {
			const highlights = await getDocumentHighlights(store, doc, pos, workspace);
			assert.deepStrictEqual(highlights.map(h => doc.getText(h.range)), ['foo.bar', '#foo.bar']);
		}
	}));

	test('Should highlight a reference and its definition without a workspace folder', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# See [Guide]', '', '[Guide]: /guide.md'));
		const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));
		assertHighlightsEqual(await getDocumentHighlights(store, doc, { line: 2, character: 3 }, workspace),
			{ range: lsp.Range.create(0, 7, 0, 12) },
			{ range: lsp.Range.create(2, 1, 2, 6) },
		);
	}));

	test('Should match angle-bracket heading text and the corresponding slug', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# A B', '[a](<#A B>) [b](#a-b)'));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		for (const position of [lsp.Position.create(0, 3), lsp.Position.create(1, 7)]) {
			assertHighlightsEqual(await getDocumentHighlights(store, doc, position, workspace),
				{ range: lsp.Range.create(0, 0, 0, 5) },
				{ range: lsp.Range.create(1, 5, 1, 9) },
				{ range: lsp.Range.create(1, 16, 1, 20) },
			);
		}
	}));

	test('Should highlight an HTML id instead of its enclosing Setext heading', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'Foo', 'More <span id="anchor"></span>', '===', '', '[jump](#anchor)',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		assertHighlightsEqual(await getDocumentHighlights(store, doc, { line: 1, character: 16 }, workspace),
			{ range: lsp.Range.create(1, 15, 1, 21) },
			{ range: lsp.Range.create(4, 7, 4, 14) },
		);
	}));

	test('Should distinguish bracketed heading text from unresolved references in the body', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# API [v2]', '', '[jump](#api-v2)', '[v2]'));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		assertHighlightsEqual(await getDocumentHighlights(store, doc, { line: 0, character: 8 }, workspace),
			{ range: lsp.Range.create(0, 0, 0, 10) },
			{ range: lsp.Range.create(2, 7, 2, 14) },
		);
		assertHighlightsEqual(await getDocumentHighlights(store, doc, { line: 3, character: 2 }, workspace),
			{ range: lsp.Range.create(3, 1, 3, 3) },
		);
	}));

	test('Should highlight a link target instead of its enclosing Setext heading', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'Foo',
			'[see](#target)',
			'===',
			'',
			'# Target',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const highlights = await getDocumentHighlights(store, doc, { line: 1, character: 8 }, workspace);
		assertHighlightsEqual(highlights,
			{ range: lsp.Range.create(4, 0, 4, 8) },
			{ range: lsp.Range.create(1, 6, 1, 13) },
		);
	}));

	test('Should highlight fragment when on header', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`# A b C`,
			``,
			`text [link](#a-b-c)`,
			`text [link](#a-B-c "title")`,
			`text [link](doc.md#a-B-c "title")`,
			``,
			`[ref]: #a-B-c "title"`,
			`<a href="&#35;a-b-c">read</a>`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const highlights = await getDocumentHighlights(store, doc, { line: 0, character: 1 }, workspace);
		assertHighlightsEqual(highlights,
			{ range: lsp.Range.create(0, 0, 0, 7) },
			{ range: lsp.Range.create(2, 12, 2, 18) },
			{ range: lsp.Range.create(3, 12, 3, 18) },
			{ range: lsp.Range.create(4, 18, 4, 24) },
			{ range: lsp.Range.create(6, 7, 6, 13) },
			{ range: lsp.Range.create(7, 9, 7, 19) },
		);
	}));

	test('Should highlight links and header when on link fragment', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`# A b C`,
			``,
			`text [link](#a-b-c)`, // trigger 1
			`text [link](#a-B-c "title")`,
			`text [link](doc.md#a-B-c "title")`, // trigger 2
			``,
			`[ref]: #a-B-c "title"`, // trigger 3
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const expected = [
			{ range: lsp.Range.create(0, 0, 0, 7) },
			{ range: lsp.Range.create(2, 12, 2, 18) },
			{ range: lsp.Range.create(3, 12, 3, 18) },
			{ range: lsp.Range.create(4, 18, 4, 24) },
			{ range: lsp.Range.create(6, 7, 6, 13) },
		];

		{
			const highlights = await getDocumentHighlights(store, doc, { line: 2, character: 14 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 4, character: 20 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 6, character: 10 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
	}));

	test('Should highlight links when on link path', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`# A b C`,
			``,
			`text [link](other.md)`, // trigger 1
			`text [link](./other.md)`, // trigger 2
			`text [link](/other.md)`, // trigger 3
			`text [link](other.md#frag)`, // trigger 4
			``,
			`[ref]: other.md`, // trigger 5

		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const expected = [
			{ range: lsp.Range.create(2, 12, 2, 20) },
			{ range: lsp.Range.create(3, 12, 3, 22) },
			{ range: lsp.Range.create(4, 12, 4, 21) },
			{ range: lsp.Range.create(5, 12, 5, 20) }, // should not include fragment range
			{ range: lsp.Range.create(7, 7, 7, 15) },
		];

		{
			const highlights = await getDocumentHighlights(store, doc, { line: 2, character: 14 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 3, character: 14 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 4, character: 14 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 5, character: 14 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 7, character: 8 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
	}));

	test('Should highlight fragment when on fragment part of link to other files', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`# a b c`,
			`text [link](other#a-b-c)`,
			`text [link](other.md#a-B-c "title")`,
			`text [link](./other.md#a-B-c "title")`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const highlights = await getDocumentHighlights(store, doc, { line: 1, character: 20 }, workspace);
		assertHighlightsEqual(highlights,
			{ range: lsp.Range.create(1, 17, 1, 23) },
			{ range: lsp.Range.create(2, 20, 2, 26) },
			{ range: lsp.Range.create(3, 22, 3, 28) },
		);
	}));

	test('Should highlight links to images', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`![](./cat.gif)`, // trigger 1
			`![](cat.gif)`,
			`[cat](./cat.gif)`,
			`[cat](cat.gif)`,
			``,
			`[ref]: cat.gif`, // trigger 2
			`[ref]: ./cat.gif`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const expectedRanges = [
			{ range: lsp.Range.create(0, 4, 0, 13) },
			{ range: lsp.Range.create(1, 4, 1, 11) },
			{ range: lsp.Range.create(2, 6, 2, 15) },
			{ range: lsp.Range.create(3, 6, 3, 13) },

			{ range: lsp.Range.create(5, 7, 5, 14) },
			{ range: lsp.Range.create(6, 7, 6, 16) },
		];

		{
			const highlights = await getDocumentHighlights(store, doc, { line: 1, character: 9 }, workspace);
			assertHighlightsEqual(highlights, ...expectedRanges);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 5, character: 9 }, workspace);
			assertHighlightsEqual(highlights, ...expectedRanges);
		}
	}));

	test('Should highlight file when on file part of link to other files', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`# a b c`,
			`text [link](other#a-b-c)`,
			`text [link](other.md#a-B-c "title")`,
			`text [link](./other.md#a-B-c "title")`,
			`text [link](other#x-y-z)`,
			`text [link](other.md#x-y-z "title")`,
			`text [link](./other.md#x-y-z "title")`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const highlights = await getDocumentHighlights(store, doc, { line: 1, character: 15 }, workspace);
		assertHighlightsEqual(highlights,
			{ range: lsp.Range.create(1, 12, 1, 17) },
			{ range: lsp.Range.create(2, 12, 2, 20) },
			{ range: lsp.Range.create(3, 12, 3, 22) },
			{ range: lsp.Range.create(4, 12, 4, 17) },
			{ range: lsp.Range.create(5, 12, 5, 20) },
			{ range: lsp.Range.create(6, 12, 6, 22) },
		);
	}));

	test('Should highlight reference links when on link reference or definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[text][DEF ]`, // trigger 1
			`[def]`,
			`[def][]`,
			`[def][def]`,
			``,
			`[def ]: http://example.com`, // trigger 2

		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const expected = [
			{ range: lsp.Range.create(0, 7, 0, 10) },
			{ range: lsp.Range.create(1, 1, 1, 4) },
			{ range: lsp.Range.create(2, 1, 2, 4) },
			{ range: lsp.Range.create(3, 6, 3, 9) },
			{ range: lsp.Range.create(5, 1, 5, 5) },
		];

		{
			const highlights = await getDocumentHighlights(store, doc, { line: 0, character: 8 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 5, character: 1 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
	}));

	test('Should highlight external links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`text [link](http://example.com/a)`, // trigger 1
			`text [link](http://example.com)`,
			`text [link](http://example.com/a)`,
			`text [link](http://example.com/b)`,
			``,
			`[ref]: http://example.com/a`, // trigger 2
			`[ref]: http://example.com/b`,

		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const expected = [
			{ range: lsp.Range.create(0, 12, 0, 32) },
			{ range: lsp.Range.create(2, 12, 2, 32) },
			{ range: lsp.Range.create(5, 7, 5, 27) },
		];

		{
			const highlights = await getDocumentHighlights(store, doc, { line: 2, character: 14 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 5, character: 8 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
	}));

	test('Should highlight auto links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`text [link](http://example.com)`,
			`text <http://example.com>`,

		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const expected = [
			{ range: lsp.Range.create(0, 12, 0, 30) },
			{ range: lsp.Range.create(1, 6, 1, 24) },
		];

		{
			const highlights = await getDocumentHighlights(store, doc, { line: 0, character: 20 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
		{
			const highlights = await getDocumentHighlights(store, doc, { line: 1, character: 20 }, workspace);
			assertHighlightsEqual(highlights, ...expected);
		}
	}));
});
