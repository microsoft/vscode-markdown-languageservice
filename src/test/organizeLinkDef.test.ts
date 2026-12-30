/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../config.js';
import { MdLinkProvider } from '../languageFeatures/documentLinks.js';
import { MdOrganizeLinkDefinitionProvider } from '../languageFeatures/organizeLinkDefs.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { noopToken } from '../util/cancellation.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { DisposableStore, joinLines, withStore, workspacePath } from './util.js';

async function getOrganizeEdits(store: DisposableStore, doc: InMemoryDocument, removeUnused = false, workspace = store.add(new InMemoryWorkspace([doc]))): Promise<lsp.TextEdit[]> {
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration({});

	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
	const organizer = new MdOrganizeLinkDefinitionProvider(linkProvider);
	return organizer.getOrganizeLinkDefinitionEdits(doc, { removeUnused }, noopToken);
}

suite('Organize link definitions', () => {
	test('Should keep duplicate definitions in place when either destination is unresolved', withStore(async (store) => {
		for (const [first, second] of [['https://example.com', '/guide.md'], ['/guide.md', 'https://example.com']]) {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('[x]', '', `[x]: ${first}`, '', 'Text', '', `[X]: ${second}`));
			const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));
			for (const removeUnused of [true, false]) {
				assert.deepStrictEqual(await getOrganizeEdits(store, doc, removeUnused, workspace), []);
			}
		}
	}));

	test('Should leave unresolved definitions in place without a workspace folder', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# [Foo]', '[foo]: /url', '[unused]: /other', '> bar'));
		const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));
		assert.deepStrictEqual(await getOrganizeEdits(store, doc, true, workspace), []);
	}));

	test('Should return empty edit for file without links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(`# h1`));
		const edits = await getOrganizeEdits(store, doc);
		assert.deepStrictEqual(edits, []);
	}));

	test('Should return empty if definitions are already sorted', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[a]: http://example.com`,
			`[b]: http://example.com`,
		));
		const edits = await getOrganizeEdits(store, doc);
		assert.deepStrictEqual(edits, []);
	}));

	test('Should sort basic link definitions', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[b]: http://example.com`,
			`[a]: http://example.com`,
		));
		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`[a]: http://example.com`,
			`[b]: http://example.com`,
		));
	}));

	test('Should move link definition to bottom of file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`x`,
			`[a]: http://example.com`,
			`y`,
		));
		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`x`,
			``,
			`y`,
			``,
			`[a]: http://example.com`,
		));
	}));

	test('Should move a multiline definition without replacing the following paragraph', withStore(async (store) => {
		const definition = '[ref]:\n  file.md';
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(definition, 'Keep this paragraph.'));
		const edits = await getOrganizeEdits(store, doc);
		assert.strictEqual(doc.previewEdits(edits), joinLines('', 'Keep this paragraph.', '', definition));
	}));

	test('Should organize thousands of scattered definitions into an existing block without overflowing the stack', withStore(async (store) => {
		const ids = Array.from({ length: 8000 }, (_, i) => String(i));
		const definition = (id: string) => `[ref-${id}]: ${id}.md`;
		const blocks = ids.map(id => `${definition(id)}\nParagraph ${id}\n\n`);
		const tail = '[first]: first.md';
		const doc = new InMemoryDocument(workspacePath('large.md'), blocks.join('') + tail);

		const edits = await getOrganizeEdits(store, doc);
		const paragraphs = ids.map(id => `\nParagraph ${id}\n\n`).join('');
		const sorted = ids.sort().map(definition).join('\n');
		assert.strictEqual(doc.previewEdits(edits), paragraphs + tail + '\n' + sorted);
	}));

	test('Should move definitions out of a list without turning them into code', withStore(async (store) => {
		const guide = joinLines(
			'[guide]:',
			'      <my guide.md>',
			'      "First',
			'       # still title text',
			'      second"',
		);
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'1. item',
			'',
			'    [ref]: file.md',
			'    ' + guide,
			'',
			'Outside [ref] and [guide].',
		));
		const result = doc.previewEdits(await getOrganizeEdits(store, doc, true));
		assert.strictEqual(result, joinLines(
			'1. item',
			'', '', '',
			'Outside [ref] and [guide].',
			'',
			guide,
			'[ref]: file.md',
		));
		assert.deepStrictEqual(await getOrganizeEdits(store, doc.replaceContents(result), true), []);
	}));

	test('Should not remove prose or headings after an incomplete definition', withStore(async (store) => {
		for (const following of ['Keep this paragraph.', '# "Heading"']) {
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines('[ref]:', following));
			assert.deepStrictEqual(await getOrganizeEdits(store, doc, /* removeUnused */ true), []);
		}
	}));

	test('Cleanup should preserve visible paragraph text and container markers', withStore(async (store) => {
		const text = joinLines('Text', '[Guide]: /home', '', '> [quote]: <web:doc>', '> following text', '', '- [item]: <web:item>', '', 'After');
		const doc = new InMemoryDocument(workspacePath('test.md'), text);
		assert.deepStrictEqual(await getOrganizeEdits(store, doc, true), []);
	}));

	test('Cleanup should keep definitions referenced in rendered definition-like text', withStore(async (store) => {
		for (const text of ['Text\n[foo]: [live]', '  [live]: explanatory text', '[live]: explanatory text']) {
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(text, '', '[live]: foo.md'));
			assert.deepStrictEqual(await getOrganizeEdits(store, doc, true), [], text);
		}
	}));

	test('Organizing should not turn rendered lines into definitions or titles', withStore(async (store) => {
		for (const text of [
			'Text\n[foo]: file.md\n"Quoted prose"\nmore',
			'Text\n[Guide]: /home\n---',
			'| Header |\n| --- |\n| 1 |\n[r]: x.md',
		]) {
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			for (const removeUnused of [false, true]) {
				assert.deepStrictEqual(await getOrganizeEdits(store, doc, removeUnused), [], text);
			}
		}
	}));

	test('Should not move the winning definition past a quoted duplicate', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[x]: first', '', '> [X]: second', '', '[b]: last', '', '[x] [b]',
		));
		const edits = await getOrganizeEdits(store, doc, true);
		assert.strictEqual(doc.previewEdits(edits), joinLines(
			'[x]: first', '', '> [X]: second', '', '', '', '[x] [b]', '', '[b]: last',
		));
	}));

	test('Should group and sort complete multiline definitions before and after prose', withStore(async (store) => {
		const a = '[a]:\n  <a file.md>\n  "First\n  title"';
		const b = '[b]:\n  b.md';
		const c = '[c]: c.md\n  (Third)';
		const d = '[d]: d.md';
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(b, d, 'Keep this.', '', c, a, ''));
		const edits = await getOrganizeEdits(store, doc);
		assert.strictEqual(doc.previewEdits(edits), joinLines('', 'Keep this.', '', a, b, c, d, ''));
	}));

	test('Should not add extra new line if one already exists', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`x`,
			`[a]: http://example.com`,
			`y`,
			``,
		));
		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`x`,
			``,
			`y`,
			``,
			`[a]: http://example.com`,
		));
	}));

	test('Should group link definitions to bottom of file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`x`,
			`[b]: http://example.com`,
			`y`,
			`[a]: http://example.com`,
		));
		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`x`,
			``,
			`y`,
			``,
			`[a]: http://example.com`,
			`[b]: http://example.com`,
		));
	}));

	test('Should sort existing definition block', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`* [SQL Server documentation]`,
			`* [SQL Server on Linux documentation]`,
			`* [SQL Server Blog]`,
			``,
			`[Transact-SQL]: https://docs.microsoft.com/sql/t-sql/language-reference`,
			`[mssql]: https://aka.ms/mssql-marketplace`,
			`[Download VS Code]: https://code.visualstudio.com/download`,
			`[SQL Server 2017 Developer Edition]: https://www.microsoft.com/sql-server/sql-server-downloads`,
			`[Build an app]: https://aka.ms/sqldev`,
			`[SQL Server documentation]: https://docs.microsoft.com/sql/sql-server/sql-server-technical-documentation`,
			`[SQL Server on Linux documentation]: https://docs.microsoft.com/sql/linux/`,
			`[SQL Server Blog]: https://blogs.technet.microsoft.com/dataplatforminsider/`,
			`[GitHub]: https://github.com/microsoft/vscode-mssql`,
			`[GitHub Issue Tracker]: https://github.com/microsoft/vscode-mssql/issues`,
		));
		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`* [SQL Server documentation]`,
			`* [SQL Server on Linux documentation]`,
			`* [SQL Server Blog]`,
			``,
			`[Build an app]: https://aka.ms/sqldev`,
			`[Download VS Code]: https://code.visualstudio.com/download`,
			`[GitHub]: https://github.com/microsoft/vscode-mssql`,
			`[GitHub Issue Tracker]: https://github.com/microsoft/vscode-mssql/issues`,
			`[mssql]: https://aka.ms/mssql-marketplace`,
			`[SQL Server 2017 Developer Edition]: https://www.microsoft.com/sql-server/sql-server-downloads`,
			`[SQL Server Blog]: https://blogs.technet.microsoft.com/dataplatforminsider/`,
			`[SQL Server documentation]: https://docs.microsoft.com/sql/sql-server/sql-server-technical-documentation`,
			`[SQL Server on Linux documentation]: https://docs.microsoft.com/sql/linux/`,
			`[Transact-SQL]: https://docs.microsoft.com/sql/t-sql/language-reference`,
		));
	}));

	test('Should preserved trailing newline', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`x`,
			`[b]: http://example.com`,
			`y`,
			``,
			`[a]: http://example.com`,
			``,
		));
		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`x`,
			``,
			`y`,
			``,
			`[a]: http://example.com`,
			`[b]: http://example.com`,
			``,
		));
	}));

	test('Should leave behind single newline after moving definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[z]: http://example.com?z`,
			`a`,
			`[x]: http://example.com?x`,
			`[x2]: http://example.com?x2`,
			`b`,
			`[y]: http://example.com?y`,
			`c`,
			``,
		));

		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			``,
			`a`,
			``,
			`b`,
			``,
			`c`,
			``,
			`[x]: http://example.com?x`,
			`[x2]: http://example.com?x2`,
			`[y]: http://example.com?y`,
			`[z]: http://example.com?z`,
		));
	}));

	test('Should not move links within code blocks', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[z]: http://example.com?z`,
			`a`,
			`~~~`,
			`[x]: http://example.com?x`,
			`~~~`,
			``,
			``,
			`    [x2]: http://example.com?x2`,
			``,
			`b`,
			`[y]: http://example.com?y`,
			`c`,
			``,
		));

		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			``,
			`a`,
			`~~~`,
			`[x]: http://example.com?x`,
			`~~~`,
			``,
			``,
			`    [x2]: http://example.com?x2`,
			``,
			`b`,
			``,
			`c`,
			``,
			`[y]: http://example.com?y`,
			`[z]: http://example.com?z`,
		));
	}));

	test('Should preserve order of duplicate link definitions', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`x`,
			`[def]: http://example.com?1`,
			`y`,
			`[def]: http://example.com?2`,
			`z`,
		));
		const edits = await getOrganizeEdits(store, doc);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`x`,
			``,
			`y`,
			``,
			`z`,
			``,
			`[def]: http://example.com?1`,
			`[def]: http://example.com?2`,
		));
	}));

	test('Should keep definitions resolved by shortcut, collapsed, full and image references', withStore(async (store) => {
		const references = '[Alpha] [BETA][] [read][gamma] ![photo][delta]';
		const a = '[ alpha ]: a.md';
		const b = '[Beta]: b.md';
		const c = '[ GAMMA ]: c.md';
		const d = '[Delta]: d.png';
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			references, '', c, b, '  [unused]: unused.md', a, d,
		));

		const edits = await getOrganizeEdits(store, doc, true);
		assert.strictEqual(doc.previewEdits(edits), joinLines(references, '', a, b, d, c));
	}));

	test('Should keep definitions used by multiline collapsed links and images', withStore(async (store) => {
		for (const eol of ['\n', '\r\n']) {
			const text = ['[foo', 'bar][] ![some', 'image][]', '', '[foo bar]: dest.md', '[some image]: photo.png'].join(eol);
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			assert.deepStrictEqual(await getOrganizeEdits(store, doc, true), []);
		}
	}));

	test('Should keep references after discarded destinations and across code span boundaries', withStore(async (store) => {
		for (const eol of ['\n', '\r\n']) {
			for (const [body, ...definitions] of [
				['[r][r](`)`) [a] `x`', '[a]: a.md', '[r]: r.md'],
				['[outer [inner [text]](inside.md)](prefix[ref])', '[ref]: ref.md'],
				['[outer [inner]](prefix[ref])', '[inner]: a.md', '[ref]: ref.md'],
				['[outer ![[inner](i)]](prefix[ref])', '[ref]: real.md'],
				['[outer ![[inner](i)][missing]](prefix[ref])', '[ref]: real.md'],
				['[outer [!note]](outer.md)', '[!note]: note.md'],
				[`[x][<!-- note -->] [ref] <!--${eol}-->`, '[<!-- note -->]: u', '[ref]: real.md'],
				[`[x][<i>] [ref] <i${eol}title="hi">`, '[<i>]: u', '[ref]: real.md'],
				['- [live](x) <!--' + eol + '\t` --> [ref] `', '[ref]: real.md'],
				[`[two${eol}words]`, '[two words]: note.md'],
				['[!foo][]', '[!foo]: x.md'],
				['- ![x] not supported', '[x]: x.png'],
			]) {
				const doc = new InMemoryDocument(workspacePath('test.md'), [body, '', ...definitions].join(eol));
				assert.deepStrictEqual(await getOrganizeEdits(store, doc, true), [], body);
			}
			const body = 'Press ` to open the [console].';
			const live = '[console]: console.md';
			const doc = new InMemoryDocument(workspacePath('test.md'), [body, '', '[`foo`]: foo.md', live].join(eol));
			assert.strictEqual(doc.previewEdits(await getOrganizeEdits(store, doc, true)), [body, '', live].join(eol));
		}
	}));

	test('A bracket inside code should not resolve a partial reference label', withStore(async (store) => {
		const body = '[live][`partial] [fake](x)`';
		const shortcut = '[live]: target.md';
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(body, '', shortcut, '[`partial]: wrong.md'));
		assert.strictEqual(doc.previewEdits(await getOrganizeEdits(store, doc, true)), joinLines(body, '', shortcut));
	}));

	test('Should preserve the winning destination and all equivalent definitions in both modes', withStore(async (store) => {
		const references = '[read][link] [a]';
		const a = '[a]: a.md';
		const first = '[Link]: <first file.md> "First"';
		const second = '[link]: second.md';
		const third = '[ Link ]: third.md';
		const unused = '[unused]: unused.md';
		for (const removeUnused of [false, true]) {
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
				references, '', first, unused, a, second, third,
			));
			const edits = await getOrganizeEdits(store, doc, removeUnused);
			const result = doc.previewEdits(edits);
			assert.strictEqual(result, joinLines(references, '', a, first, second, third, ...(removeUnused ? [] : [unused])));
			assert.deepStrictEqual(await getOrganizeEdits(store, doc.replaceContents(result), removeUnused), []);
		}
	}));

	test('Should move complete destinations and titles without reconstructing the Markdown', withStore(async (store) => {
		const guide = '[guide]: <folder/file name.md#heading>  "Guide \\"title\\""';
		const api = '[api]: api.md\t\'API title\'';
		const empty = '[empty]: <> (Empty)';
		const docs = '[docs]:\u00a0docs.md';
		const text = 'See [guide], [api], [empty] and [docs].';
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			guide, text, '', empty, docs, '[unused]: old.md', api,
		));

		const edits = await getOrganizeEdits(store, doc, true);
		const result = doc.previewEdits(edits);
		assert.strictEqual(result, joinLines('', text, '', api, docs, empty, guide));
		assert.deepStrictEqual(await getOrganizeEdits(store, doc.replaceContents(result), true), []);
	}));

	test('Should keep shortcuts before an interrupted target but not before valid empty targets', withStore(async (store) => {
		const text = joinLines(
			'[a](file.md "unfinished',
			'',
			'# [live](live.md) end") [b]() [c](<>)',
			'',
			'[a]: a.md',
		);
		const doc = new InMemoryDocument(workspacePath('test.md'), text + '\n[b]: b.md\n[c]: c.md');
		const edits = await getOrganizeEdits(store, doc, true);
		assert.strictEqual(doc.previewEdits(edits), text);
	}));

	test('Should preserve definitions used by adjacent images and nested references', withStore(async (store) => {
		const text = joinLines(
			'![A][a]![B][b] [C][c][D][d] [outer [in]][missing] [![see [s]](a.png)](page.md)',
			'x <i title="<!--"> [live][id] <!--',
			'-->',
			'',
			'[a]: a.png', '[b]: b.png', '[c]: c.md', '[d]: d.md', '[id]: live.md', '[in]: doc.md', '[s]: s.md',
		);
		const doc = new InMemoryDocument(workspacePath('test.md'), text + '\n[unused]: old.md');
		const edits = await getOrganizeEdits(store, doc, true);
		assert.strictEqual(doc.previewEdits(edits), text);
	}));

	test('Should remove unused definitions when enabled', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`text [b] text`,
			``,
			`[a]: http://example.com`,
			`[b]: http://example.com`,
		));
		const edits = await getOrganizeEdits(store, doc, /* removeUnused */ true);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`text [b] text`,
			``,
			`[b]: http://example.com`,
		));
	}));

	test('Should remove the last unused definition without moving quoted prose or adding a block', withStore(async (store) => {
		const prose = '"First line\nsecond line" begins a sentence.';
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines('[unused]: file.md', prose));
		const edits = await getOrganizeEdits(store, doc, true);
		assert.strictEqual(doc.previewEdits(edits), joinLines('', prose));
	}));

	test('Should sort and remove unused definitions when enabled', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`text [a] text [link][c]`,
			``,
			`[c]: http://example.com?c`,
			`[b]: http://example.com?b`,
			`[a]: http://example.com?a`,
		));
		const edits = await getOrganizeEdits(store, doc, /* removeUnused */ true);
		const newContent = doc.previewEdits(edits);
		assert.deepStrictEqual(newContent, joinLines(
			`text [a] text [link][c]`,
			``,
			`[a]: http://example.com?a`,
			`[c]: http://example.com?c`,
		));
	}));
});
