/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration, LsConfiguration, PreferredMdPathExtensionStyle } from '../config.js';
import { MdLinkProvider } from '../languageFeatures/documentLinks.js';
import { MdUpdatePastedLinksProvider } from '../languageFeatures/updatePastedLinks.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { noopToken } from '../util/cancellation.js';
import { IWorkspace } from '../workspace.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { DisposableStore, joinLines, withStore, workspacePath } from './util.js';


async function applyUpdateLinksEdits(store: DisposableStore, docs: { copyFrom: InMemoryDocument, pasteTo: InMemoryDocument }, edits: readonly lsp.TextEdit[], workspace: IWorkspace, configOverrides: Partial<LsConfiguration> = {}): Promise<string | undefined> {
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration(configOverrides);

	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));

	const rewriteProvider = new MdUpdatePastedLinksProvider(config, linkProvider);
	const metadata = await rewriteProvider.prepareDocumentPaste(docs.copyFrom, [], noopToken);
	const rewriteEdits = await rewriteProvider.provideDocumentPasteEdits(docs.pasteTo, edits, metadata, noopToken);
	return rewriteEdits && docs.pasteTo.previewEdits(rewriteEdits);
}


suite('Update pasted links', () => {

	test('Should noop for empty edit', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines());
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('other.md'), ''), pasteTo: doc },
			[], workspace);
		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should noop for non link paste', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines());
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 0), 'file.md')
			], workspace);
		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should noop for http link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines());
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 0), '[link](http://example.com)')
			], workspace);
		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should noop for absolute links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines());
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 0), '[link](/other.md)')
			], workspace);
		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should rewrite basic link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines());
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 0), '![](img.png "title")'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines('![](sub/img.png "title")'));
	}));

	test('Should encode rebased path segments without changing queries, fragments or titles', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('a b/close)dir/hash#dir/query?dir/percent%20dir/doc.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
		const text = '[link](img%201.png?size=2#part%201 "title") [next](<other.md#>)';

		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), text),
		], workspace);

		const prefix = 'a%20b/close%29dir/hash%23dir/query%3Fdir/percent%2520dir/';
		assert.strictEqual(result, `[link](${prefix}img%201.png?size=2#part%201 "title") [next](<${prefix}other.md#>)`);
	}));

	test('Should preserve Markdown escapes and character references in pasted destinations', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('new dir/source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
		const text = String.raw`[a](file\_name.md) [b](x\(1\).png) [c](<a\<b\>.png>) [d](a&amp;b.md)`;

		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), text),
		], workspace);
		assert.strictEqual(result, String.raw`[a](new%20dir/file\_name.md) [b](new%20dir/x\(1\).png) [c](<new%20dir/a\<b\>.png>) [d](new%20dir/a&amp;b.md)`);
	}));

	test('Should only rebase the real HTML attribute and retain encoded quotes', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('sub/source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
		const text = `<img data-src="preview.png" src = 'writer%27s/image.png'>`;
		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), text),
		], workspace);
		assert.strictEqual(result, `<img data-src="preview.png" src = 'sub/writer%27s/image.png'>`);
	}));

	test('Should rebase a quoted HTML value containing Markdown syntax only once', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('sub/source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), 'Go <img src = "s[1](copy).png"> [real](file.md)'),
		], workspace);
		assert.strictEqual(result, 'Go <img src = "sub/s[1](copy).png"> [real](sub/file.md)');
	}));

	test('Should rebase multiline links without treating label text as a definition', withStore(async (store) => {
		const text = joinLines(
			'> [first', '> [ref]: second](doc.md)',
			'', '![first', '[alt]:', '  second](image.png)',
			'', '[first', '[url]: second](https://example.com)',
		);
		const copyFrom = new InMemoryDocument(workspacePath('sub/source.md'), text);
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), text),
		], workspace);
		assert.strictEqual(result, joinLines(
			'> [first', '> [ref]: second](sub/doc.md)',
			'', '![first', '[alt]:', '  second](sub/image.png)',
			'', '[first', '[url]: second](https://example.com)',
		));
	}));

	test('Should keep a scheme-like filename relative after rebasing', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('sub/target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), '[a](sub/git+ssh:notes.md#part) [b](sub/plain.md)'),
		], workspace);
		assert.strictEqual(result, '[a](./git+ssh:notes.md#part) [b](plain.md)');
	}));

	test('Should not treat numeric HTML character references as fragments', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('sub/source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
		const sameDir = new InMemoryDocument(workspacePath('sub/target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo, sameDir]));
		const text = '<a href="Bob&#39;s.md?x=1&amp;y=2#intro">link</a>';
		const edits = [lsp.TextEdit.insert(lsp.Position.create(0, 0), text)];

		assert.strictEqual(await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, edits, workspace),
			'<a href="sub/Bob&#39;s.md?x=1&amp;y=2#intro">link</a>');
		assert.strictEqual(await applyUpdateLinksEdits(store, { copyFrom, pasteTo: sameDir }, edits, workspace), undefined);
	}));

	test('Should keep entity-encoded HTML fragments and queries when dropping the target filename', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
		const text = '<a href="target.md&#35;intro">one</a> <a href="t&#97;rget.md&quest;x=1&amp;y=2&#x23;end">two</a>';

		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), text),
		], workspace);
		assert.strictEqual(result, '<a href="&#35;intro">one</a> <a href="&quest;x=1&amp;y=2&#x23;end">two</a>');
	}));

	test('Should rebase paths with encoded directory separators', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('sub/target.md'), '');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));

		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), String.raw`[link](sub%2Ffile.md#section) [a](sub%2ffile\_name.md) [b](sub%2Fdir%2Ffile\_name.md?q#part)`),
		], workspace);
		assert.strictEqual(result, String.raw`[link](file.md#section) [a](file\_name.md) [b](dir%2Ffile\_name.md?q#part)`);
	}));

	test('Should keep separate paste ranges intact when encoding HTML and Markdown links', withStore(async (store) => {
		const copyFrom = new InMemoryDocument(workspacePath('a#b/source.md'), '');
		const pasteTo = new InMemoryDocument(workspacePath('target.md'), 'first\nsecond');
		const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));

		const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
			lsp.TextEdit.insert(lsp.Position.create(0, 0), '<img src="photo.png">'),
			lsp.TextEdit.insert(lsp.Position.create(1, 0), '[link](doc.md#intro)'),
		], workspace);
		assert.strictEqual(result, '<img src="a%23b/photo.png">first\n[link](a%23b/doc.md#intro)second');
	}));

	test(`Should noop if relative link isn't actually rewritten`, withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines());
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('other.md'), ''), pasteTo: doc },
			[
				// Pasted relative link can be used both in original and pasted locations
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 0), '![](img.png "title")'),
			], workspace);

		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should noop when pasting into code block', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'```',
			'xxx',
			'```',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(1, 0, 1, 3), '![](img.png "title")'),
			], workspace);

		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should rewrite multiple pasted links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abc',
			'efg'
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 3), '![](img.png "title") ![alt](../img2.png)'),
				lsp.TextEdit.replace(lsp.Range.create(1, 0, 1, 3), '![](img3.png "title") ![alt](../img4.png)'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'![](sub/img.png "title") ![alt](img2.png)',
			'![](sub/img3.png "title") ![alt](img4.png)',
		));
	}));

	test('Should handle mix of link and non-link pastes', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abc',
			'efg',
			'hij',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 3), '![](img.png "title") ![alt](../img2.png)'),
				lsp.TextEdit.replace(lsp.Range.create(1, 0, 1, 3), 'some text'),
				lsp.TextEdit.replace(lsp.Range.create(2, 0, 2, 3), '![](img3.png "title") ![alt](../img4.png)'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'![](sub/img.png "title") ![alt](img2.png)',
			'some text',
			'![](sub/img3.png "title") ![alt](img4.png)',
		));
	}));

	test('Should rewrite basic link inline', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abc xxx def',
			'123 xxx 456',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 7), '![](img.png "title")'),
				lsp.TextEdit.replace(lsp.Range.create(1, 4, 1, 7), '![](img.png "title")'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'abc ![](sub/img.png "title") def',
			'123 ![](sub/img.png "title") 456',
		));
	}));

	test('Should rewrite with multiple pastes on same line', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'123456789',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 1, 0, 1), '[text1](x.md "title")'),
				lsp.TextEdit.replace(lsp.Range.create(0, 5, 0, 8), '[text2](y.md "title")'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'1[text1](sub/x.md "title")2345[text2](sub/y.md "title")9',
		));
	}));

	test('Should rewrite definitions', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abcdef',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 10), '[ref]: ./file.md'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'[ref]: sub/file.md',
		));
	}));

	test('Should rewrite <img> src', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abcdef',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 1, 0, 3), '<img src="./cat.png">'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'a<img src="sub/cat.png">def',
		));
	}));

	test('Should not apply when paste creates a new link from incomplete text', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'a [text',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 7), '](./file.md)'),
			], workspace);

		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should rewrite definitions', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abcdef',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 10), '[ref]: ./file.md'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'[ref]: sub/file.md',
		));
	}));

	test('Should noop pasting fragment back to same file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'# header',
			''
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: doc, pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(1, 0, 1, 3), '[a](#header)'),
			], workspace);

		assert.strictEqual(resultDocText, undefined);
	}));

	test('Should rewrite fragment link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abcdef',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 1, 0, 3), '[text](#header)'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			'a[text](sub/other.md#header)def',
		));
	}));

	test('Should remove file name when copying fragment link back to own file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'# header',
			'abcdef',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(1, 1, 1, 3), '[text](./doc.md#header)'),
			], workspace);

		assert.strictEqual(resultDocText, joinLines(
			`# header`,
			'a[text](#header)def',
		));
	}));

	test('Should respect file ending config', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'abcdef',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const resultDocText = await applyUpdateLinksEdits(store,
			{ copyFrom: new InMemoryDocument(workspacePath('sub/other.md'), ''), pasteTo: doc },
			[
				lsp.TextEdit.replace(lsp.Range.create(0, 0, 0, 10), '[ref]: ./file.md'),
			], workspace,
			{
				preferredMdPathExtensionStyle: PreferredMdPathExtensionStyle.removeExtension
			});

		assert.strictEqual(resultDocText, joinLines(
			'[ref]: sub/file',
		));
	}));

	suite('Rewrite reference links', () => {
		test('Should import a multiline definition once, rebasing the path and preserving its syntax', withStore(async (store) => {
			const copyFrom = new InMemoryDocument(workspacePath('new dir/source.md'), joinLines(
				'[a]', '', '[a]:', '  <a b.md?x#part>', '  "First', '  second"',
			));
			const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
			const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
			const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
				lsp.TextEdit.insert(lsp.Position.create(0, 0), '[a] [A]'),
			], workspace);
			assert.strictEqual(result, joinLines('[a] [A]', '', '[a]:', '  <new%20dir/a b.md?x#part>', '  "First', '  second"'));
		}));

		test('Should import a quoted definition without its container markers', withStore(async (store) => {
			const copyFrom = new InMemoryDocument(workspacePath('source.md'), joinLines(
				'[a]', '', '> > [a]:', '>> <web:doc>', '> > "First', '>> second"',
			));
			const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
			const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
			const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
				lsp.TextEdit.insert(lsp.Position.create(0, 0), '[a]'),
			], workspace);
			assert.strictEqual(result, joinLines('[a]', '', '[a]:', '<web:doc>', '"First', 'second"'));
		}));

		test('Should preserve a deeply nested quote prefix interrupted by a non-breaking space', withStore(async (store) => {
			const depth = 30;
			const continuation = `${'>  '.repeat(depth - 1)}\u00a0> file.md`;
			const copyFrom = new InMemoryDocument(workspacePath('source.md'), joinLines(
				'[a]', '', `${'> '.repeat(depth)}[a]:`, continuation,
			));
			const pasteTo = new InMemoryDocument(workspacePath('target.md'), '');
			const workspace = store.add(new InMemoryWorkspace([copyFrom, pasteTo]));
			const result = await applyUpdateLinksEdits(store, { copyFrom, pasteTo }, [
				lsp.TextEdit.insert(lsp.Position.create(0, 0), '[a]'),
			], workspace);
			assert.strictEqual(result, joinLines('[a]', '', '[a]:', continuation));
		}));

		test('Should add definition when pasting reference link', withStore(async (store) => {
			const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
				'abcdef',
			));
			const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(
				`[ref]`,
				``,
				`[ref]: http://example.com`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

			const resultDocText = await applyUpdateLinksEdits(store,
				{ copyFrom: doc2, pasteTo: doc1 },
				[
					lsp.TextEdit.replace(lsp.Range.create(0, 3, 0, 3), `[ref]`),
				], workspace);

			assert.strictEqual(resultDocText, joinLines(
				'abc[ref]def',
				``,
				`[ref]: http://example.com`,
			));
		}));

		test('Should not remove existing link definition', withStore(async (store) => {
			const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
				'[ref]',
				'abc',
				``,
				`[ref]: http://example.com/1`,
			));
			const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(
				`[ref2]`,
				``,
				`[ref2]: http://example.com/2`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

			const resultDocText = await applyUpdateLinksEdits(store,
				{ copyFrom: doc2, pasteTo: doc1 },
				[
					lsp.TextEdit.replace(lsp.Range.create(1, 0, 1, 3), `[ref2]`),
				], workspace);

			assert.strictEqual(resultDocText, joinLines(
				'[ref]',
				'[ref2]',
				``,
				`[ref]: http://example.com/1`,
				`[ref2]: http://example.com/2`,
			));
		}));

		test('Should skip adding definition if ref exactly matches one is existing doc', withStore(async (store) => {
			const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
				'[ref]',
				'abc',
				``,
				`[ref]: http://example.com`,
			));
			const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(
				`[ref]: http://example.com`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

			const resultDocText = await applyUpdateLinksEdits(store,
				{ copyFrom: doc2, pasteTo: doc1 },
				[
					lsp.TextEdit.replace(lsp.Range.create(1, 0, 1, 3), `[ref]`),
				], workspace);

			assert.strictEqual(resultDocText, undefined);
		}));

		test('Should add one definition per ref', withStore(async (store) => {
			const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
				'abcdef',
				'123456',
			));
			const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(
				`[ref1]: http://example.com/1`,
				`[ref2]: http://example.com/2`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

			const resultDocText = await applyUpdateLinksEdits(store,
				{ copyFrom: doc2, pasteTo: doc1 },
				[
					lsp.TextEdit.replace(lsp.Range.create(0, 3, 0, 3), `[ref1] [ref2] [ref1]`),
					lsp.TextEdit.replace(lsp.Range.create(1, 3, 1, 3), `[ref1] [ref2] [ref1]`),
				], workspace);

			assert.strictEqual(resultDocText, joinLines(
				'abc[ref1] [ref2] [ref1]def',
				'123[ref1] [ref2] [ref1]456',
				``,
				`[ref1]: http://example.com/1`,
				`[ref2]: http://example.com/2`,
			));
		}));
	});
});
