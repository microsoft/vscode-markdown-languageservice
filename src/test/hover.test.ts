/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import Token from 'markdown-it/lib/token.mjs';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../config.js';
import { MdLinkProvider } from '../languageFeatures/documentLinks.js';
import { MdHoverProvider } from '../languageFeatures/hover.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { noopToken } from '../util/cancellation.js';
import { URI } from '../util/vscodeUri.js';
import { IWorkspace } from '../workspace.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { assertRangeEqual, DisposableStore, joinLines, withStore, workspacePath } from './util.js';


function getHover(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position, workspace: IWorkspace) {
	const engine = createNewMarkdownEngine();
	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(getLsConfiguration({}), engine, workspace, tocProvider, nulLogger));
	const provider = new MdHoverProvider(linkProvider);
	return provider.provideHover(doc, pos, noopToken);
}

async function flatTokenizeContents(contents: lsp.MarkupContent) {
	const engine = createNewMarkdownEngine();
	const tokens = await engine.tokenize(new InMemoryDocument(workspacePath('fake'), contents.value));

	function flatten(tokens: readonly Token[]): Token[] {
		const out: Token[] = [];
		for (const token of tokens) {
			out.push(token);
			if (token.children) {
				out.push(...flatten(flatten(token.children)));
			}
		}
		return out;
	}
	return flatten(tokens as Token[]);
}

async function findMdImageSrc(hover: lsp.Hover): Promise<URI | undefined> {
	assert.ok(lsp.MarkupContent.is(hover.contents));
	const tokens = await flatTokenizeContents(hover.contents);
	const img = tokens.find(t => t.type === 'image')!;
	const src = img!.attrs?.find((x: [string, string]) => x[0] === 'src')?.[1];
	if (!src) {
		return;
	}
	const parsed = URI.parse(src);

	// Remove `|width=...` from path
	return parsed.with({
		path: parsed.path.split('|')[0]
	});
}

suite('Hover', () => {
	test('Should return nothing if not on path', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`![img](./cat.png "title")`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		assert.ok(!await getHover(store, doc, { line: 0, character: 0 }, workspace));
		assert.ok(!await getHover(store, doc, { line: 0, character: 3 }, workspace));
		assert.ok(!await getHover(store, doc, { line: 0, character: 19 }, workspace));
	}));

	test('Should show the first matching reference definition as literal text', withStore(async (store) => {
		const definition = '[Guide]: <docs/my guide.md> "Read `this`"';
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'[read][guide]',
			'[Guide]',
			'[GUIDE][]',
			'[missing]',
			'',
			definition,
			'[guide]: other.md',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		for (const [line, start] of [[0, 7], [1, 1], [2, 1]]) {
			const hover = await getHover(store, doc, { line, character: start + 1 }, workspace);
			assert.ok(hover);
			assert.deepStrictEqual(hover.contents, { kind: lsp.MarkupKind.PlainText, value: definition });
			assertRangeEqual(lsp.Range.create(line, start, line, start + 5), hover.range!);
		}
		assert.strictEqual(await getHover(store, doc, { line: 0, character: 2 }, workspace), undefined);
		assert.strictEqual(await getHover(store, doc, { line: 3, character: 2 }, workspace), undefined);
	}));

	test('Should include a reference destination on the next line', withStore(async (store) => {
		const definition = '[guide]:\r\n  <my guide.md> "Guide"';
		const doc = new InMemoryDocument(workspacePath('doc.md'), '[guide]\r\n\r\n' + definition);
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const hover = await getHover(store, doc, { line: 0, character: 2 }, workspace);
		assert.deepStrictEqual(hover?.contents, { kind: lsp.MarkupKind.PlainText, value: definition });
	}));

	test('Should hover over the exact trimmed label including the last character', withStore(async (store) => {
		for (const text of ['![photo][]', '[  photo  ]', '[   photo][]', '[text][  photo  ]']) {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(text, '', '[photo]: image.png'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const hover = await getHover(store, doc, { line: 0, character: text.lastIndexOf('o') }, workspace);
			assert.ok(hover?.range, text);
			assert.strictEqual(doc.getText(hover.range), 'photo');
		}
	}));

	test('An indented greater-than sign in a multiline title should not change the winning definition', withStore(async (store) => {
		const first = '[x]: old.md "first\n    > intro"';
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('[x]', '', first, '[x]: new.md'));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		const hover = await getHover(store, doc, { line: 0, character: 1 }, workspace);
		assert.deepStrictEqual(hover?.contents, { kind: lsp.MarkupKind.PlainText, value: first });
	}));

	test('Should include complete reference titles but not subsequent prose', withStore(async (store) => {
		for (const definition of [
			'[guide]: guide.md\n  "Next line"',
			'[guide]: guide.md "First \\"line\\"\nsecond line"',
			'[guide]: guide.md "First\\\nsecond"',
			'[guide]:\r\n  <my guide.md>\r\n  \'First\r\n  second\'',
			'[guide]: guide.md\n  (First\n  second)',
		]) {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('[guide]', '', definition, 'Keep this paragraph.'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const hover = await getHover(store, doc, { line: 0, character: 2 }, workspace);
			assert.deepStrictEqual(hover?.contents, { kind: lsp.MarkupKind.PlainText, value: definition });
		}
	}));

	test('Should not treat quoted prose or an interrupted title as a reference title', withStore(async (store) => {
		const definition = '[guide]: guide.md';
		for (const prose of ['"Quoted" text', '"Unfinished', '"First\n  \nsecond"', '"First\n# Heading\nsecond"']) {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('[guide]', '', definition, prose));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const hover = await getHover(store, doc, { line: 0, character: 2 }, workspace);
			assert.deepStrictEqual(hover?.contents, { kind: lsp.MarkupKind.PlainText, value: definition });
		}
	}));

	test('Should return image hover on MD image path', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`![img](./cat.png)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const hover = await getHover(store, doc, { line: 0, character: 10 }, workspace);
		assert.ok(hover);

		const src = await findMdImageSrc(hover);
		assert.strictEqual(src?.toString(), workspacePath('cat.png').toString());

		assertRangeEqual(lsp.Range.create(0, 7, 0, 16), hover.range!);
	}));

	test('Should handle MD images with spaces', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`![img](<./s p a c e.png>)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const hover = await getHover(store, doc, { line: 0, character: 10 }, workspace);
		assert.ok(hover);

		const src = await findMdImageSrc(hover);
		assert.strictEqual(src?.toString(), workspacePath('s p a c e.png').toString());

		assertRangeEqual(lsp.Range.create(0, 8, 0, 23), hover.range!);
	}));

	test('Should provide hover on <img> src', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`<img src="cat.png">`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const hover = await getHover(store, doc, { line: 0, character: 12 }, workspace);
		assert.ok(hover);

		const src = await findMdImageSrc(hover);
		assert.strictEqual(src?.toString(), workspacePath('cat.png').toString());

		assertRangeEqual(lsp.Range.create(0, 10, 0, 17), hover.range!);
	}));
});
