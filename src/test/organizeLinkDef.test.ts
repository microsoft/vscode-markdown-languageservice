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

function createLinkProvider(store: DisposableStore, doc: InMemoryDocument): MdLinkProvider {
	const workspace = store.add(new InMemoryWorkspace([doc]));
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration({});

	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	return store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
}

async function getOrganizeEdits(store: DisposableStore, doc: InMemoryDocument, removeUnused = false): Promise<lsp.TextEdit[]> {
	const organizer = new MdOrganizeLinkDefinitionProvider(createLinkProvider(store, doc));
	return organizer.getOrganizeLinkDefinitionEdits(doc, { removeUnused }, noopToken);
}

suite('Organize link definitions', () => {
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

	for (const title of ['"A title"', `'A title'`, '(A title)']) {
		test(`Should preserve definition syntax when sorting titles ${title}`, withStore(async (store) => {
			const first = `[a]: docs.md ${title}`;
			const second = `[b]: <folder/file name.md#heading> ${title}`;
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(second, first));

			const edits = await getOrganizeEdits(store, doc);
			const newContent = doc.previewEdits(edits);
			assert.strictEqual(newContent, joinLines(first, second));
			const organizedDoc = new InMemoryDocument(workspacePath('test.md'), newContent);
			assert.deepStrictEqual(await getOrganizeEdits(store, organizedDoc), []);
		}));

		test(`Should not detach a title on the next line ${title}`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
				`[a] [b]`,
				``,
				`[a]: a.md`,
				`[b]: b.md`,
				`  ${title}`,
			));

			assert.deepStrictEqual(await getOrganizeEdits(store, doc, /* removeUnused */ true), []);
		}));

		test(`Should not detach a multiline title starting on the next line ${title}`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
				`[b]`,
				``,
				`[b]: b.md`,
				`  ${title.replace(' ', '\n  ')}`,
			));

			assert.deepStrictEqual(await getOrganizeEdits(store, doc, /* removeUnused */ true), []);
		}));
	}

	for (const prose of [
		`"Quoted text" followed by more words.`,
		`'Twas late.`,
		`"A quote\nends here," she said.`,
		`(Read the next line\nfor details) before continuing.`,
		`"Not a title.\n\nA separate paragraph."`,
	]) {
		test(`Should still move a definition followed by prose: ${prose.split('\n')[0]}`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(`[b]: b.md`, prose));

			const edits = await getOrganizeEdits(store, doc);
			assert.strictEqual(doc.previewEdits(edits), joinLines(``, prose, ``, `[b]: b.md`));
		}));
	}

	test('Should remove an unused definition followed by an apostrophe', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(`[unused]: other.md`, `'90s music is back.`, ``, `[a]`, ``, `[a]: a.md`));

		const edits = await getOrganizeEdits(store, doc, /* removeUnused */ true);
		assert.strictEqual(doc.previewEdits(edits), joinLines(``, `'90s music is back.`, ``, `[a]`, ``, `[a]: a.md`));
	}));

	test('Should preserve angle brackets without a title', withStore(async (store) => {
		const first = `[a]: <file name.md>`;
		const second = `[b]: <other.md>`;
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(second, first));

		const edits = await getOrganizeEdits(store, doc);
		assert.strictEqual(doc.previewEdits(edits), joinLines(first, second));
	}));

	test('Should preserve whitespace around titles', withStore(async (store) => {
		const first = `[a]: docs.md\t"Bare title"  `;
		const second = `[b]: <file name.md>  'Bracketed title'\t`;
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(second, first));

		const edits = await getOrganizeEdits(store, doc);
		assert.strictEqual(doc.previewEdits(edits), joinLines(first, second));
	}));

	test('Should not duplicate destination characters when normalizing separator whitespace', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[b]:\u00a0docs.md "A \\"quoted\\" title"`,
			`[a]: <> "Empty"`,
		));

		const edits = await getOrganizeEdits(store, doc);
		assert.strictEqual(doc.previewEdits(edits), joinLines(
			`[a]: <> "Empty"`,
			`[b]: docs.md "A \\"quoted\\" title"`,
		));
	}));

	test('Should not split a multiline title from its definition', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`See [guide] and [api].`,
			``,
			`[api]: api.md "The API`,
			`continued"`,
			`[guide]: guide.md`,
		));

		assert.deepStrictEqual(await getOrganizeEdits(store, doc, /* removeUnused */ true), []);
	}));

	for (const trailingText of ['', '\ntext']) {
		test(`Should sort adjacent multiline definitions ${trailingText ? 'before text' : 'at the end of the document'}`, withStore(async (store) => {
			const z = joinLines(`[z]:`, `  <a file.md>`, `  "title"`);
			const a = joinLines(`[a]: a.md`, `  "A title`, `  continued"`);
			const block = joinLines(z, a);
			const doc = new InMemoryDocument(workspacePath('test.md'), block + trailingText);
			const provider = createLinkProvider(store, doc);
			const [first, second] = (await provider.getLinks(doc)).definitions;
			// Supply complete ranges even with a parser that only reports the first line.
			first.source.range.end = doc.positionAt(z.length);
			second.source.range.end = doc.positionAt(block.length);

			const organizer = new MdOrganizeLinkDefinitionProvider(provider);
			const edits = await organizer.getOrganizeLinkDefinitionEdits(doc, {}, noopToken);
			assert.strictEqual(doc.previewEdits(edits), (trailingText ? '\ntext\n\n' : '') + joinLines(a, z));
		}));
	}

	test('Should preserve definition syntax when moving to the end', withStore(async (store) => {
		const definition = `[ref]: <file name.md> "Link title"`;
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(`before`, definition, `after`));

		const edits = await getOrganizeEdits(store, doc);
		assert.strictEqual(doc.previewEdits(edits), joinLines(`before`, ``, `after`, ``, definition));
	}));

	test('Should preserve definition syntax when removing unused definitions', withStore(async (store) => {
		const definition = `[ref]: <file name.md> "Link title"`;
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text][ref]`,
			``,
			definition,
			`[unused]: other.md`,
		));

		const edits = await getOrganizeEdits(store, doc, /* removeUnused */ true);
		assert.strictEqual(doc.previewEdits(edits), joinLines(`[text][ref]`, ``, definition));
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
