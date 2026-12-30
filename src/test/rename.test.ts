/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../config.js';
import { createLanguageService } from '../index.js';
import { createWorkspaceLinkCache } from '../languageFeatures/documentLinks.js';
import { MdReferencesProvider } from '../languageFeatures/references.js';
import { MdRenameProvider } from '../languageFeatures/rename.js';
import { githubSlugifier } from '../slugify.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { noopToken } from '../util/cancellation.js';
import { URI } from '../util/vscodeUri.js';
import { IWorkspace } from '../workspace.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryNotebookWorkspace, InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { assertRangeEqual, DisposableStore, joinLines, withStore, workspacePath } from './util.js';


/**
 * Get prepare rename info.
 */
function prepareRename(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position, workspace: IWorkspace): Promise<undefined | { readonly range: lsp.Range; readonly placeholder: string }> {
	const config = getLsConfiguration({});
	const engine = createNewMarkdownEngine();
	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkCache = store.add(createWorkspaceLinkCache(engine, workspace));
	const referenceComputer = store.add(new MdReferencesProvider(config, workspace, tocProvider, linkCache, nulLogger));
	const renameProvider = new MdRenameProvider(config, workspace, engine, referenceComputer, tocProvider, githubSlugifier, nulLogger);
	return renameProvider.prepareRename(doc, pos, noopToken);
}

/**
 * Get all the edits for the rename.
 */
function getRenameEdits(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position, newName: string, workspace: IWorkspace): Promise<lsp.WorkspaceEdit | undefined> {
	const config = getLsConfiguration({});
	const engine = createNewMarkdownEngine();
	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkCache = store.add(createWorkspaceLinkCache(engine, workspace));
	const referencesProvider = store.add(new MdReferencesProvider(config, workspace, tocProvider, linkCache, nulLogger));
	const renameProvider = new MdRenameProvider(config, workspace, engine, referencesProvider, tocProvider, githubSlugifier, nulLogger);
	return renameProvider.provideRenameEdits(doc, pos, newName, noopToken);
}

interface ExpectedTextEdit {
	readonly uri: URI;
	readonly edits: readonly lsp.TextEdit[];
}

interface ExpectedFileRename {
	readonly originalUri: URI;
	readonly newUri: URI;
}

function assertEditsEqual(actualEdit: lsp.WorkspaceEdit, ...expectedEdits: ReadonlyArray<ExpectedTextEdit | ExpectedFileRename>) {
	// Check file renames
	const expectedFileRenames = expectedEdits.filter(expected => 'originalUri' in expected) as ExpectedFileRename[];
	const actualFileRenames = actualEdit.documentChanges?.filter(edit => lsp.RenameFile.is(edit)) as lsp.RenameFile[] ?? [];
	assert.strictEqual(actualFileRenames.length, expectedFileRenames.length, `File rename count should match`);
	for (let i = 0; i < actualFileRenames.length; ++i) {
		const expected = expectedFileRenames[i];
		const actual = actualFileRenames[i];
		assert.strictEqual(actual.oldUri.toString(), expected.originalUri.toString(), `File rename '${i}' should have expected 'from' resource`);
		assert.strictEqual(actual.newUri.toString(), expected.newUri.toString(), `File rename '${i}' should have expected 'to' resource`);
	}

	// Check text edits
	const actualTextEdits = actualEdit.documentChanges?.filter(edit => lsp.TextDocumentEdit.is(edit)) as lsp.TextDocumentEdit[] ?? [];
	const expectedTextEdits = expectedEdits.filter(expected => 'edits' in expected) as ExpectedTextEdit[];
	assert.strictEqual(actualTextEdits.length, expectedTextEdits.length, `Reference counts should match`);
	for (let i = 0; i < actualTextEdits.length; ++i) {
		const expected = expectedTextEdits[i];
		const actual = actualTextEdits[i];

		if ('edits' in expected) {
			const actualDoc = actual.textDocument.uri;
			assert.strictEqual(actualDoc, expected.uri.toString(), `Ref '${i}' has expected document`);

			const actualEditForDoc = actual.edits;
			const expectedEditsForDoc = expected.edits;
			assert.strictEqual(actualEditForDoc.length, expectedEditsForDoc.length, `Edit counts for '${actualDoc}' should match`);

			for (let g = 0; g < actualEditForDoc.length; ++g) {
				assertRangeEqual(actualEditForDoc[g].range, expectedEditsForDoc[g].range, `Edit '${g}' of '${actualDoc}' has expected expected range. Expected range: ${JSON.stringify(actualEditForDoc[g].range)}. Actual range: ${JSON.stringify(expectedEditsForDoc[g].range)}`);
				assert.strictEqual(actualEditForDoc[g].newText, expectedEditsForDoc[g].newText, `Edit '${g}' of '${actualDoc}' has expected edits`);
			}
		}
	}
}

suite('Rename', () => {

	suite('Header rename', () => {

		test('Renaming a fragment without a declaration should leave paths and other fragments intact', withStore(async (store) => {
			for (const file of ['a.pdf', 'missing.md']) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), `# [a](${file}#page=1)`);
				const other = new InMemoryDocument(workspacePath('other.md'), `[b](${file}#page=2) [c](${file}) [d](${file}#page=1)`);
				const workspace = store.add(new InMemoryWorkspace([doc, other, workspacePath('a.pdf')]));
				const position = doc.positionAt(doc.getText().indexOf('page'));
				assert.strictEqual(await getRenameEdits(store, doc, position, '!!!', workspace), undefined);
				const edit = await getRenameEdits(store, doc, position, 'New', workspace);
				const changes = edit!.documentChanges!.filter(lsp.TextDocumentEdit.is);
				assert.strictEqual(changes.length, 2);
				for (const target of [doc, other]) {
					const change = changes.find(change => change.textDocument.uri === target.uri)!;
					assert.strictEqual(target.previewEdits(change.edits), target.getText().replace('#page=1', '#new'));
				}
			}
		}));

		test('Renaming an unresolved fragment should exclude links that resolve to headings', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), '# FooBar');
			const other = new InMemoryDocument(workspacePath('other.md'), '[literal](doc.md#Foo.Bar) [heading](<doc.md#Foo.Bar>) [again](doc.md#Foo.Bar)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			const edit = await getRenameEdits(store, other, { line: 0, character: 18 }, 'New', workspace);
			const change = edit?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(other.previewEdits(change.edits), '[literal](doc.md#new) [heading](<doc.md#Foo.Bar>) [again](doc.md#new)');
		}));

		test('Unresolved fragments should share aliases only for the same existing file', withStore(async (store) => {
			const text = '[short](guide#missing) [long](guide.md#missing)';
			const doc = new InMemoryDocument(workspacePath('links.md'), text);
			const guide = new InMemoryDocument(workspacePath('guide.md'), '# Other');
			for (const files of [[], [guide], [guide, workspacePath('guide')]]) {
				const workspace = store.add(new InMemoryWorkspace([doc, ...files]));
				for (const start of [text.indexOf('missing'), text.lastIndexOf('missing')]) {
					const edit = await getRenameEdits(store, doc, doc.positionAt(start), 'New', workspace);
					const change = edit?.documentChanges?.[0];
					assert.ok(lsp.TextDocumentEdit.is(change));
					const expected = files.length === 1 ? text.replaceAll('missing', 'new') : text.slice(0, start) + text.slice(start).replace('missing', 'new');
					assert.strictEqual(doc.previewEdits(change.edits), expected);
				}
			}
		}));

		test('Rename should refresh references when a sibling cell changes after prepare', withStore(async (store) => {
			const uri = URI.parse('vscode-notebook-cell:/notes.ipynb');
			const first = new InMemoryDocument(uri.with({ fragment: 'one' }), '# Target');
			const second = new InMemoryDocument(uri.with({ fragment: 'two' }), '[go](#target)');
			const workspace = store.add(new InMemoryNotebookWorkspace([first, second]));
			const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
			const link = lsp.Position.create(0, 8);
			await service.prepareRename(second, link, noopToken);
			workspace.updateDocument(first.replaceContents(joinLines('# Wrong!', '', '# Target')));
			assertEditsEqual((await service.getRenameEdit(second, link, 'Next', noopToken))!,
				{ uri: first.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(2, 2, 2, 8), 'Next')] },
				{ uri: second.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(0, 6, 0, 12), 'next')] });

			const heading = lsp.Position.create(2, 3);
			await service.prepareRename(first, heading, noopToken);
			workspace.updateDocument(second.replaceContents('[go](#absent)'));
			assertEditsEqual((await service.getRenameEdit(first, heading, 'Next', noopToken))!,
				{ uri: first.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(2, 2, 2, 8), 'Next')] });
		}));

		test('Rename should follow notebook navigation from either cell even with duplicate headings', withStore(async (store) => {
			const uri = URI.parse('vscode-notebook-cell:/notes.ipynb');
			for (const duplicate of [false, true]) {
				const first = new InMemoryDocument(uri.with({ fragment: 'one' }), '# Target');
				const second = new InMemoryDocument(uri.with({ fragment: 'two' }), joinLines(duplicate ? '# Target' : '# Other', '[go](#target)'));
				const workspace = store.add(new class extends InMemoryNotebookWorkspace {
					override async stat() { return undefined; }
					override async getAllMarkdownDocuments() { return []; }
				}([first, second]));
				const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
				const link = lsp.Position.create(1, 8);
				const heading = lsp.Position.create(0, 3);
				assert.strictEqual((await service.getReferences(second, heading, { includeDeclaration: false }, noopToken)).length, 0);
				const edit = await service.getRenameEdit(first, heading, 'Next', noopToken);
				assertEditsEqual(edit!,
					{ uri: first.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 8), 'Next')] },
					{ uri: second.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(1, 6, 1, 12), 'next')] });
				assert.deepStrictEqual(await service.getRenameEdit(second, link, 'Next', noopToken), edit);
				for (const change of edit!.documentChanges!.filter(lsp.TextDocumentEdit.is)) {
					const cell = change.textDocument.uri === first.uri ? first : second;
					workspace.updateDocument(cell.applyEdits(change.edits));
				}
				assert.deepStrictEqual(await service.getDefinition(second, link, noopToken), { uri: first.uri, range: lsp.Range.create(0, 0, 0, 6) });
				workspace.updateDocument(first.replaceContents(joinLines('# Next', duplicate ? '[other](#target)' : '[other](#other)')));
				assert.strictEqual(await service.getRenameEdit(second, heading, 'Next', noopToken), undefined);
			}
		}));

		test('Rename should not reuse prepared edits across notebook cells', withStore(async (store) => {
			const uri = URI.parse('vscode-notebook-cell:/notes.ipynb');
			const first = new InMemoryDocument(uri.with({ fragment: 'one' }), joinLines('# [note]', '', '[note]: /file'));
			const second = new InMemoryDocument(uri.with({ fragment: 'two' }), joinLines('# [note]', '', 'keep this line', '', '[note]: /more'));
			const workspace = store.add(new InMemoryWorkspace([first, second]));
			const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
			const position = lsp.Position.create(0, 4);
			await service.prepareRename(first, position, noopToken);
			const change = (await service.getRenameEdit(second, position, 'New', noopToken))?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(change.textDocument.uri, second.uri);
			assert.strictEqual(second.previewEdits(change.edits), joinLines('# [note][New]', '', 'keep this line', '', '[New]: /more'));
		}));

		test('Rename should preserve literal angle-bracket HTML ids alongside similar heading slugs', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# FooBar', '', '<span id="foo.bar"></span>', '', '[go](<#foo.bar>) [heading](#foobar)'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			for (const position of [lsp.Position.create(2, 12), lsp.Position.create(4, 10)]) {
				const change = (await getRenameEdits(store, doc, position, 'Next', workspace))?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), doc.getText().replaceAll('foo.bar', 'next'));
			}
		}));

		test('Rename should preserve the enclosing reference when an HTML id is selected', withStore(async (store) => {
			const label = '[Title <span id="anchor"></span>]';
			const tail = joinLines('', '', `${label}: guide.md`, '', '[jump](#anchor)');
			for (const [prefix, suffix] of [['# ', ''], ['# ', '[]'], ['See ', ''], ['See ', '[]']]) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), prefix + label + suffix + tail);
				const workspace = store.add(new InMemoryWorkspace([doc]));
				const position = doc.positionAt(doc.getText().indexOf('anchor'));
				assert.strictEqual((await prepareRename(store, doc, position, workspace))?.placeholder, 'anchor');
				const change = (await getRenameEdits(store, doc, position, 'Next', workspace))?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), prefix + label.replace('anchor', 'next') + label + tail.replace('#anchor', '#next'));
			}
		}));

		test('Rename should leave an undefined reference around an HTML id as plain text', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), 'See [Title <span id="anchor"></span>] [jump](#anchor)');
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = doc.positionAt(doc.getText().lastIndexOf('anchor'));
			const change = (await getRenameEdits(store, doc, position, 'Next', workspace))?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), doc.getText().replaceAll('anchor', 'next'));
		}));

		test('Rename should not expand a label matching a definition inside a paragraph', withStore(async (store) => {
			const label = '[Title <span id="anchor"></span>]';
			for (const suffix of ['', '[]']) {
				const tail = joinLines('', '', 'Paragraph', `${label}: dest.md`, '', '[jump](#anchor)');
				const doc = new InMemoryDocument(workspacePath('doc.md'), label + suffix + tail);
				const workspace = store.add(new InMemoryWorkspace([doc]));
				const change = (await getRenameEdits(store, doc, doc.positionAt(doc.getText().indexOf('anchor')), 'Next', workspace))?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), label.replace('anchor', 'next') + suffix + tail.replace('#anchor', '#next'));
			}
		}));

		test('Rename should ignore HTML ids in inline and definition titles', withStore(async (store) => {
			const title = `'<span id="foo.bar"></span>'`;
			const links = joinLines(`[title](x ${title})`, '', `[key]: x ${title}`);
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# FooBar', '', links, '', '[jump](<#foo.bar>)'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
			const pos = doc.positionAt(doc.getText().lastIndexOf('foo.bar'));
			const jump = (await service.getDocumentLinks(doc, noopToken)).find(link => doc.getText(link.range) === '#foo.bar');
			assert.ok(jump);
			assert.ok((await service.resolveDocumentLink(jump, noopToken))?.target?.endsWith('#L1,1'));
			const change = (await service.getRenameEdit(doc, pos, 'Next', noopToken))?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines('# Next', '', links, '', '[jump](<#next>)'));
		}));

		test('Navigation and rename should ignore HTML ids only in rendered image labels', withStore(async (store) => {
			const label = '[<span id="foo.bar"></span>]';
			for (const [syntax, visible] of [
				[`!${label}(image.png)`, false], [`!${label}[img]`, false], [`!${label}[]`, false], [`!${label}`, false],
				[`${label}(page.md)`, true], [`!${label}[missing]`, true],
			] as const) {
				const text = joinLines('# FooBar', '', syntax, '', '[jump](<#foo.bar>)', '', '[img]: image.png', `${label}: image.png`);
				const doc = new InMemoryDocument(workspacePath('doc.md'), text);
				const workspace = store.add(new InMemoryWorkspace([doc]));
				const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
				const pos = lsp.Position.create(4, 10);
				const definition = await service.getDefinition(doc, pos, noopToken);
				assert.ok(lsp.Location.is(definition), syntax);
				assert.strictEqual(definition.range.start.line, visible ? 2 : 0, syntax);
				const change = (await service.getRenameEdit(doc, pos, 'Next', noopToken))?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change), syntax);
				const expected = visible ? text.replace('foo.bar', 'next') : text.replace('FooBar', 'Next');
				assert.strictEqual(doc.previewEdits(change.edits), expected.replace('#foo.bar', '#next'), syntax);
			}
		}));

		test('Rename should treat HTML in a full reference key as part of the key', withStore(async (store) => {
			const key = '<span id="anchor"></span>';
			const doc = new InMemoryDocument(workspacePath('doc.md'), `[text][${key}]\n\n[${key}]: dest.md`);
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const pos = doc.positionAt(doc.getText().indexOf('anchor'));
			assert.strictEqual((await prepareRename(store, doc, pos, workspace))?.placeholder, key);
			const change = (await getRenameEdits(store, doc, pos, 'Next', workspace))?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), '[text][Next]\n\n[Next]: dest.md');
		}));

		test('Rename should distinguish escaped tags in a heading from raw HTML', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# \\<span id="anchor">', '', '<div>', '\\<span id="raw"></span>', '</div>'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			assert.strictEqual((await prepareRename(store, doc, lsp.Position.create(0, 14), workspace))?.placeholder, '<span id="anchor">');
			assert.strictEqual((await prepareRename(store, doc, lsp.Position.create(3, 12), workspace))?.placeholder, 'raw');
		}));

		test('Rename should reject stale title links and skip removed links even with a noncanonical URI', withStore(async (store) => {
			const uri = 'file:///c:/workspace/doc.md';
			const doc = new InMemoryDocument(URI.parse(uri), joinLines('# Old [details](#old-details)', '', '[a](#old-details)'));
			Object.defineProperty(doc, 'uri', { value: uri });
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const pos = lsp.Position.create(0, 3);
			assert.strictEqual(await getRenameEdits(store, doc, pos, 'New [details](#old-details)', workspace), undefined);
			const change = (await getRenameEdits(store, doc, pos, 'New', workspace))?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines('# New', '', '[a](#new)'));
		}));

		test('Rename should check local links in a target outside the enumerated workspace', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), '[link](../outside.md#x)');
			const other = new InMemoryDocument(workspacePath('..', 'outside.md'), joinLines('# X <span id="keep"></span>', '', '[go](<#keep>)'));
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			workspace.getAllMarkdownDocuments = async () => [doc];
			assert.strictEqual(await getRenameEdits(store, doc, lsp.Position.create(0, 21), 'New', workspace), undefined);
		}));

		test('Rename should follow navigation when two extensions match a link', withStore(async (store) => {
			const first = new InMemoryDocument(workspacePath('a.md'), '# A B');
			const second = new InMemoryDocument(workspacePath('a.markdown'), '# A B');
			const doc = new InMemoryDocument(workspacePath('doc.md'), '[b](<a#A B>) [c](a#a-b)');
			const workspace = store.add(new InMemoryWorkspace([first, second, doc]));
			const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger, markdownFileExtensions: ['md', 'markdown'] }));
			const pos = lsp.Position.create(0, 2);
			assert.strictEqual((await service.getRenameEdit(second, pos, 'New', noopToken))?.documentChanges?.length, 1);
			const changes = (await service.getRenameEdit(first, pos, 'New', noopToken))!.documentChanges!.filter(lsp.TextDocumentEdit.is);
			assert.strictEqual(doc.previewEdits(changes.find(change => change.textDocument.uri === doc.uri)!.edits), '[b](<a#new>) [c](a#new)');
		}));

		test('Rename should reject an angle-bracket replacement that would be slugified twice', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# Foo', '', '[jump](<#Foo>)'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const fromHeading = (text: string) => githubSlugifier.fromHeading('h-' + text);
			const parser = { ...createNewMarkdownEngine(), slugifier: { fromHeading, fromFragment: githubSlugifier.fromFragment, createBuilder: () => ({ add: fromHeading }) } };
			const service = store.add(createLanguageService({ workspace, parser, logger: nulLogger }));
			assert.strictEqual(await service.getRenameEdit(doc, lsp.Position.create(0, 2), 'Bar', noopToken), undefined);
			const edit = await service.getRenameEdit(doc, lsp.Position.create(0, 2), 'FOO', noopToken);
			assertEditsEqual(edit!, { uri: doc.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 5), 'FOO')] });
		}));

		test('Should preserve encoded path and fragment boundaries when renaming a heading', withStore(async (store) => {
			const target = new InMemoryDocument(workspacePath('R&D.md'), '# Intro');
			const doc = new InMemoryDocument(workspacePath('index.md'), joinLines(
				`<a href="R&amp;D.md&#x23intro">link</a>`,
				`<a href='R&#38;D.md&#35;intro'>link</a>`,
				`<a href="R&amp;D.md&num;intro">link</a>`,
				'', '[ref]: <R&D.md#intro>',
			));
			const workspace = store.add(new InMemoryWorkspace([target, doc]));
			const edit = await getRenameEdits(store, target, { line: 0, character: 3 }, 'Apple', workspace);
			const changes = edit?.documentChanges?.find(change => lsp.TextDocumentEdit.is(change) && change.textDocument.uri === doc.uri);
			assert.ok(lsp.TextDocumentEdit.is(changes));
			assert.strictEqual(doc.previewEdits(changes.edits), joinLines(
				`<a href="R&amp;D.md&#x23;apple">link</a>`,
				`<a href='R&#38;D.md&#35;apple'>link</a>`,
				`<a href="R&amp;D.md&num;apple">link</a>`,
				'', '[ref]: <R&D.md#apple>',
			));
		}));

		test('Rename on header should not include leading #', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# abc`
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 0, character: 0 }, workspace);
			assertRangeEqual(info!.range, lsp.Range.create(0, 2, 0, 5));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 0 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 5), 'New Header')
				]
			});
		}));

		test('Rename on header should include leading or trailing #s', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### abc ###`
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 0, character: 0 }, workspace);
			assertRangeEqual(info!.range, lsp.Range.create(0, 4, 0, 7));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 0 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 7), 'New Header')
				]
			});
		}));

		test('Rename on header in block quote should only replace header text', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`> # Foo`,
				``,
				`[link](#foo)`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 4 }, 'Bar', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 7), 'Bar'),
					lsp.TextEdit.replace(lsp.Range.create(2, 8, 2, 11), 'bar'),
				]
			});
		}));

		test('Rename on header in list should only replace header text', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`- # Foo`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 4 }, 'Bar', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 7), 'Bar'),
				]
			});
		}));

		test('Rename on setext header in block quote should only replace header text', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`> Foo`,
				`> ===`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 2 }, 'Bar', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 5), 'Bar'),
				]
			});
		}));

		test('Rename on empty headers should preserve delimiters and leave file links alone', withStore(async (store) => {
			for (const [source, expected] of [
				['#', '# Title'],
				['> #', '> # Title'],
				['## ', '## Title'],
				['- ### ###', '- ### Title ###'],
			]) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), source);
				const other = new InMemoryDocument(workspacePath('other.md'), '[file](doc.md) [top](doc.md#)');
				const workspace = store.add(new InMemoryWorkspace([doc, other]));
				const position = lsp.Position.create(0, source.indexOf('#'));
				const info = await prepareRename(store, doc, position, workspace);
				assert.ok(info?.placeholder);
				assert.deepStrictEqual(info.range.start, info.range.end);

				const edit = await getRenameEdits(store, doc, position, 'Title', workspace);
				assert.strictEqual(edit!.documentChanges!.length, 1);
				const change = edit!.documentChanges![0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), expected);
			}
		}));

		test('Rename from the second line of a setext header should preserve the underline and update later anchors', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), '> Foo\r\n> More\r\n> ===\r\n\r\n# Bar\r\n\r\n[one](#foomore) [two](#bar)');
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = lsp.Position.create(1, 2);
			const info = await prepareRename(store, doc, position, workspace);
			assertRangeEqual(info!.range, lsp.Range.create(0, 2, 1, 6));

			const edit = await getRenameEdits(store, doc, position, 'Bar', workspace);
			const change = edit!.documentChanges![0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), '> Bar\r\n> ===\r\n\r\n# Bar\r\n\r\n[one](#bar) [two](#bar-1)');
		}));

		test('Rename should cancel if the new Setext title stops being a heading', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'Foo',
				'===',
				'',
				'# Bar',
				'# Baz',
				'[one](#foo) [two](#bar) [three](#baz)',
			));
			const other = new InMemoryDocument(workspacePath('other.md'), '[one](doc.md#foo) [two](doc.md#bar)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));

			for (const title of ['---', '# Bar', 'Bar\n---\nBaz']) {
				const edit = await getRenameEdits(store, other, { line: 0, character: 14 }, title, workspace);
				assert.strictEqual(edit, undefined);
			}
		}));

		test('Rename should cancel when a linked duplicate loses its fragment', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), '#\n#');
			const other = new InMemoryDocument(workspacePath('other.md'), '[second](doc.md#-1)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			const position = lsp.Position.create(0, 0);
			assert.strictEqual(await getRenameEdits(store, doc, position, 'Title', workspace), undefined);

			const unlinked = store.add(new InMemoryWorkspace([doc]));
			assert.ok(await getRenameEdits(store, doc, position, 'Title', unlinked));
		}));

		test('Rename should prefer an HTML id over a containing Setext heading', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'Foo', 'More <span id="anchor"></span>', '===', '', '[jump](#anchor)',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = doc.positionAt(doc.getText().indexOf('anchor'));
			assert.strictEqual((await prepareRename(store, doc, position, workspace))?.placeholder, 'anchor');
			const edit = await getRenameEdits(store, doc, position, 'target', workspace);
			const change = edit?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), doc.getText().replaceAll('anchor', 'target'));
		}));

		test('Rename should only edit a shadowed HTML id, leaving links to the heading intact', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'Foo', '<span id="foo"></span>', '===', '', '[jump](#foo)',
			));
			const other = new InMemoryDocument(workspacePath('other.md'), '[jump](doc.md#foo)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			const position = lsp.Position.create(1, 11);
			const info = await prepareRename(store, doc, position, workspace);
			assert.strictEqual(info?.placeholder, 'foo');
			assertRangeEqual(info.range, lsp.Range.create(1, 10, 1, 13));
			const edit = await getRenameEdits(store, doc, position, 'target', workspace);
			assertEditsEqual(edit!, { uri: doc.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(1, 10, 1, 13), 'target')] });
		}));

		test('Rename should reject an HTML id that would redirect incoming links', withStore(async (store) => {
			for (const before of ['# Next', '<div id="next"></div>']) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(before, '', '<span id="old"></span>'));
				for (const target of ['doc.md#old', '<doc.md#old>']) {
					const other = new InMemoryDocument(workspacePath('other.md'), `[go](${target})`);
					const workspace = store.add(new InMemoryWorkspace([doc, other]));
					assert.strictEqual(await getRenameEdits(store, doc, { line: 2, character: 11 }, 'Next', workspace), undefined);
				}
			}
		}));

		test('A new HTML id must not capture links to a different heading', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# Old', '', '# FooBar'));
			const other = new InMemoryDocument(workspacePath('other.md'), '[go](<doc.md#foo.bar>)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			const position = lsp.Position.create(0, 3);
			for (const name of ['Old', 'New']) {
				assert.strictEqual(await getRenameEdits(store, doc, position, `${name} <span id="foo.bar"></span>`, workspace), undefined);
			}
			assert.ok(await getRenameEdits(store, doc, position, 'New <span id="unrelated"></span>', workspace));
		}));

		test('Rename should preserve the winning HTML id, not just its slug', withStore(async (store) => {
			const id = '<span id="keep"></span>';
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(`# Title ${id}`, '', id, '', '[go](#keep)'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = lsp.Position.create(0, 3);
			assert.strictEqual(await getRenameEdits(store, doc, position, 'New', workspace), undefined);
			assert.ok(await getRenameEdits(store, doc, position, `New ${id}`, workspace));
		}));

		test('Rename should protect linked HTML ids removed with a heading title', withStore(async (store) => {
			const title = joinLines('Foo', 'More <span id="anchor"></span>', '===');
			const position = lsp.Position.create(0, 1);
			for (const [local, external] of [['[jump](#anchor)', ''], ['', '[jump](doc.md#anchor)']]) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(title, '', local));
				const other = new InMemoryDocument(workspacePath('other.md'), external);
				const workspace = store.add(new InMemoryWorkspace([doc, other]));
				assert.strictEqual(await getRenameEdits(store, doc, position, 'New', workspace), undefined);
				assert.ok(await getRenameEdits(store, doc, position, 'New <span id="anchor"></span>', workspace));
			}

			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'Foo', '[self](#anchor) <span id="anchor"></span>', '===',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			assert.ok(await getRenameEdits(store, doc, position, 'New', workspace));
		}));

		test('Rename should cancel if a later heading is lost', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# Foo', '# Bar'));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 2 }, 'New\n```', workspace);
			assert.strictEqual(edit, undefined);
		}));

		test('Rename should match later headings by line even if a new heading is inserted', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# Foo', '# Bar', '[later](#bar)'));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 2 }, 'New\n# Bar', workspace);
			const change = edit!.documentChanges![0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines('# New', '# Bar', '# Bar', '[later](#bar-1)'));
		}));

		test('Rename should skip self and duplicate links inside the replaced title only', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'Foo',
				'[Self](#fooselfmore)[More](#bar)',
				'===',
				'',
				'# Bar',
				'[one](#fooselfmore) [two](#bar)',
				'<span id="other"></span>',
			));
			const other = new InMemoryDocument(workspacePath('other.md'), '[one](doc.md#fooselfmore) [two](doc.md#bar)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 1 }, 'Bar', workspace);
			const changes = edit!.documentChanges!.filter(lsp.TextDocumentEdit.is);
			assert.strictEqual(doc.previewEdits(changes.find(change => change.textDocument.uri === doc.uri)!.edits),
				joinLines('Bar', '===', '', '# Bar', '[one](#bar) [two](#bar-1)', '<span id="other"></span>'));
			assert.strictEqual(other.previewEdits(changes.find(change => change.textDocument.uri === other.uri)!.edits),
				'[one](doc.md#bar) [two](doc.md#bar-1)');
		}));

		test('Rename on a link in a Setext continuation should target the linked heading', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'Foo',
				'[see](#target)',
				'===',
				'',
				'# Target',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = lsp.Position.create(1, 8);

			const info = await prepareRename(store, doc, position, workspace);
			assert.strictEqual(info?.placeholder, 'Target');
			const edit = await getRenameEdits(store, doc, position, 'New Name', workspace);
			assertEditsEqual(edit!, {
				uri: doc.$uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(4, 2, 4, 8), 'New Name'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 13), 'new-name'),
				]
			});
		}));

		test('Rename on an unresolved reference in a heading should rename the heading', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'# API [v2]',
				'',
				'[jump](#api-v2)',
				'[v2]',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = lsp.Position.create(0, 8);

			const info = await prepareRename(store, doc, position, workspace);
			assert.strictEqual(info?.placeholder, 'API [v2]');
			const edit = await getRenameEdits(store, doc, position, 'New API', workspace);
			const change = edit!.documentChanges![0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines('# New API', '', '[jump](#new-api)', '[v2]'));
		}));

		test('Rename on header should include trailing # that is part of header text', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# C#`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 2 }, 'F#', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 4), 'F#'),
				]
			});
		}));

		test('Rename on header should pick up links in doc', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### A b C`, // rename here
				`[text](#a-b-c)`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 0 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 9), 'New Header'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 13), 'new-header'),
				]
			});
		}));

		test('Rename on link should use slug for link', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### A b C`,
				`[text](#a-b-c)`, // rename here
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 1, character: 10 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 9), 'New Header'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 13), 'new-header'),
				]
			});
		}));

		test('Rename on link definition should work', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### A b C`,
				`[text](#a-b-c)`,
				`[ref]: #a-b-c`// rename here
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 2, character: 10 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 9), 'New Header'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 13), 'new-header'),
					lsp.TextEdit.replace(lsp.Range.create(2, 8, 2, 13), 'new-header'),
				]
			});
		}));

		test('Rename on header should pick up links across files', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const otherUri = workspacePath('other.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### A b C`, // rename here
				`[text](#a-b-c)`,
			));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 0 }, 'New Header', new InMemoryWorkspace([
				doc,
				new InMemoryDocument(otherUri, joinLines(
					`[text](#a-b-c)`, // Should not find this
					`[text](./doc.md#a-b-c)`, // But should find this
					`[text](./doc#a-b-c)`, // And this
				))
			]));
			assertEditsEqual(edit!, {
				uri: uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 9), 'New Header'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 13), 'new-header'),
				]
			}, {
				uri: otherUri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(1, 16, 1, 21), 'new-header'),
					lsp.TextEdit.replace(lsp.Range.create(2, 13, 2, 18), 'new-header'),
				]
			});
		}));

		test('Rename on link should pick up links across files', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const otherUri = workspacePath('other.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### A b C`,
				`[text](#a-b-c)`,  // rename here
			));

			const edit = await getRenameEdits(store, doc, { line: 1, character: 10 }, 'New Header', new InMemoryWorkspace([
				doc,
				new InMemoryDocument(otherUri, joinLines(
					`[text](#a-b-c)`, // Should not find this
					`[text](./doc.md#a-b-c)`, // But should find this
					`[text](./doc#a-b-c)`, // And this
				))
			]));
			assertEditsEqual(edit!, {
				uri: uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 9), 'New Header'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 13), 'new-header'),
				]
			}, {
				uri: otherUri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(1, 16, 1, 21), 'new-header'),
					lsp.TextEdit.replace(lsp.Range.create(2, 13, 2, 18), 'new-header'),
				]
			});
		}));

		test('Rename on link in other file should pick up all refs', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const otherUri = workspacePath('other.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### A b C`,
				`[text](#a-b-c)`,
			));

			const otherDoc = new InMemoryDocument(otherUri, joinLines(
				`[text](#a-b-c)`,
				`[text](./doc.md#a-b-c)`,
				`[text](./doc#a-b-c)`
			));

			const expectedEdits = [
				{
					uri: uri, edits: [
						lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 9), 'New Header'),
						lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 13), 'new-header'),
					]
				}, {
					uri: otherUri, edits: [
						lsp.TextEdit.replace(lsp.Range.create(1, 16, 1, 21), 'new-header'),
						lsp.TextEdit.replace(lsp.Range.create(2, 13, 2, 18), 'new-header'),
					]
				}
			];

			{
				// Rename on header with file extension
				const edit = await getRenameEdits(store, otherDoc, { line: 1, character: 17 }, 'New Header', new InMemoryWorkspace([
					doc,
					otherDoc
				]));
				assertEditsEqual(edit!, ...expectedEdits);
			}
			{
				// Rename on header without extension
				const edit = await getRenameEdits(store, otherDoc, { line: 2, character: 15 }, 'New Header', new InMemoryWorkspace([
					doc,
					otherDoc
				]));
				assertEditsEqual(edit!, ...expectedEdits);
			}
		}));

		test('Rename on header should rename html tags', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### A b C`, // rename here
				`<a href="#a-b-c">text</a>`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 0 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 9), 'New Header'),
					lsp.TextEdit.replace(lsp.Range.create(1, 10, 1, 15), 'new-header'),
				]
			});
		}));

		test('Rename should add unique id when new name duplicates existing header', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# header a`,
				`# header b`,
				`# header a`,
				`[h1](#header-a)`,
				`[h1](#header-b)`,
				`[h1](#header-a-1)`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			{
				const edit = await getRenameEdits(store, doc, { line: 1, character: 0 }, 'header a', workspace);
				assertEditsEqual(edit!, {
					uri, edits: [
						// Update link to duplicated header after new header
						lsp.TextEdit.replace(lsp.Range.create(5, 6, 5, 16), 'header-a-2'),

						// And the header itself
						lsp.TextEdit.replace(lsp.Range.create(1, 2, 1, 10), 'header a'),
						lsp.TextEdit.replace(lsp.Range.create(4, 6, 4, 14), 'header-a-1'),

					]
				});
			}
		}));

		test('Rename should update angle-bracket links to a shifted heading using its title', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# Start', '# A B'));
			const other = new InMemoryDocument(workspacePath('other.md'), '[jump](<doc.md#A B>) [slug](doc.md#a-b)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			for (const [source, position, name, slug] of [
				[doc, lsp.Position.create(0, 3), 'A B', 'a-b-1'],
				[other, lsp.Position.create(0, 16), 'New', 'new'],
			] as const) {
				const edit = await getRenameEdits(store, source, position, name, workspace);
				const changes = edit!.documentChanges!.filter(lsp.TextDocumentEdit.is);
				assert.strictEqual(other.previewEdits(changes.find(c => c.textDocument.uri === other.uri)!.edits),
					`[jump](<doc.md#${slug}>) [slug](doc.md#${slug})`);
				assert.strictEqual(doc.previewEdits(changes.find(c => c.textDocument.uri === doc.uri)!.edits),
					source === doc ? joinLines('# A B', '# A B') : joinLines('# Start', '# New'));
			}
		}));

		test('Rename in a list should update links to a nested duplicate header across files', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				`- # Foo`,
				``,
				`    # Bar`,
				``,
				`[one](#foo) [two](#bar)`,
			));
			const other = new InMemoryDocument(workspacePath('other.md'), '[one](doc.md#foo) [two](doc.md#bar)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 4 }, 'Bar', workspace);
			assertEditsEqual(edit!, {
				uri: doc.$uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(4, 19, 4, 22), 'bar-1'),
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 7), 'Bar'),
					lsp.TextEdit.replace(lsp.Range.create(4, 7, 4, 10), 'bar'),
				]
			}, {
				uri: other.$uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 31, 0, 34), 'bar-1'),
					lsp.TextEdit.replace(lsp.Range.create(0, 13, 0, 16), 'bar'),
				]
			});
		}));

		test('Rename should update duplicate suffixes for both the old and new title across files', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('> # A', '# A', '# B', '# A', '# B'));
			const other = new InMemoryDocument(workspacePath('other.md'),
				'[a](doc.md#A-1) [b](doc.md#B) [a](doc.md#a-2) [b](doc.md#b-1) [local](#b)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 4 }, 'B', workspace);
			const changes = edit!.documentChanges!.filter(lsp.TextDocumentEdit.is);
			assert.strictEqual(doc.previewEdits(changes.find(change => change.textDocument.uri === doc.uri)!.edits),
				joinLines('> # B', '# A', '# B', '# A', '# B'));
			assert.strictEqual(other.previewEdits(changes.find(change => change.textDocument.uri === other.uri)!.edits),
				'[a](doc.md#a) [b](doc.md#b-1) [a](doc.md#a-1) [b](doc.md#b-2) [local](#b)');
		}));

		test('Rename should remove ids when renaming duplicated header to new name', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# header`,
				`# header`,
				`[h1](#header)`,
				`[h1](#header-1)`
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 0 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					// Update previously duplicated header
					lsp.TextEdit.replace(lsp.Range.create(3, 6, 3, 14), 'header'),

					// And main header
					lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 8), 'New Header'),
					lsp.TextEdit.replace(lsp.Range.create(2, 6, 2, 12), 'new-header'),
				]
			});
		}));
	});

	suite('Reference rename', () => {
		test('Rename should not redirect a paragraph reference to another definition', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('Read [guide][old]', '[old]: /guide.md', '', '[new key]: /other.md'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			assert.strictEqual(await getRenameEdits(store, doc, { line: 0, character: 14 }, 'New  Key', workspace), undefined);
		}));

		test('Rename should enforce the reference label limit in Unicode code points', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# [old]', '', '[old]: /guide.md'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = lsp.Position.create(2, 2);
			for (const char of ['x', '\u{1F600}']) {
				const key = char.repeat(999);
				const edit = await getRenameEdits(store, doc, position, key, workspace);
				const change = edit?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), joinLines(`# [old][${key}]`, '', `[${key}]: /guide.md`));
				assert.strictEqual(await getRenameEdits(store, doc, position, key + char, workspace), undefined);
			}
		}));

		test('Rename should not let code or HTML cross a reference boundary', withStore(async (store) => {
			for (const [body, key] of [['# [ref] `tail`', 'a`b'], ['[foo *bar [baz][ref]*][ref]', 'a`b'], ['[ref] -->', 'a<!--']]) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(body, '', '[ref]: /uri'));
				const workspace = store.add(new InMemoryWorkspace([doc]));
				assert.strictEqual(await getRenameEdits(store, doc, { line: 2, character: 2 }, key, workspace), undefined, body);
			}
		}));

		test('Rename should allow delimiters that leave references intact', withStore(async (store) => {
			for (const [body, key] of [['[ref]', 'a`b'], ['# [ref][]', 'a`b`'], ['[ref] [ref]', 'a\\`b'], ['[ref]', '<i>']]) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(body, '', '[ref]: /uri'));
				const workspace = store.add(new InMemoryWorkspace([doc]));
				const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
				const change = (await service.getRenameEdit(doc, { line: 2, character: 2 }, key, noopToken))?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change), key);
				workspace.updateDocument(doc.replaceContents(doc.previewEdits(change.edits)));
				const target = await service.getDefinition(doc, doc.positionAt(doc.getText().indexOf(key)), noopToken);
				assert.ok(lsp.Location.is(target) && target.range.start.line === 2, key);
			}
		}));

		test('Rename in a heading should ignore a definition-like paragraph continuation', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'# See [Guide]', '', '[jump](#see-guide)', '', 'Paragraph', '[Guide]: /home',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 8 }, 'Manual', workspace);
			const change = edit?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines(
				'# Manual', '', '[jump](#manual)', '', 'Paragraph', '[Guide]: /home',
			));
		}));

		test('Rename should edit both reference labels without a workspace folder', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'# See [Guide]', '', '[Guide]: /guide.md',
			));
			const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));
			for (const position of [lsp.Position.create(0, 8), lsp.Position.create(2, 3)]) {
				const edit = await getRenameEdits(store, doc, position, 'Manual', workspace);
				const change = edit?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), joinLines('# See [Guide][Manual]', '', '[Manual]: /guide.md'));
			}
		}));

		test('Rename in a heading should follow a reference defined in a blockquote or list', withStore(async (store) => {
			for (const prefix of ['> ', '- ', '1. ', '- - ', '- > ', '> 1. - ']) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
					'# See [Guide]', '', '[jump](#see-guide)', '', `${prefix}[guide]: /home`,
				));
				const workspace = store.add(new InMemoryWorkspace([doc]));

				const edit = await getRenameEdits(store, doc, { line: 0, character: 8 }, 'Manual', workspace);
				const change = edit?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), joinLines(
					'# See [Guide][Manual]', '', '[jump](#see-guide)', '', `${prefix}[Manual]: /home`,
				));
			}
		}));

		test('Rename should ignore reference syntax across blocks and inside heading HTML or code', withStore(async (store) => {
			const title = joinLines('[', '# Guide]', '# <!-- [Guide] -->', '# <span title="[Guide]">Title</span>', '# `[Guide]`');
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(title, '', '[Guide]: /home'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, doc.positionAt(doc.getText().lastIndexOf('Guide')), 'Manual', workspace);
			const change = edit?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines(title, '', '[Manual]: /home'));
		}));

		test('Rename should treat a list Setext reference as a title, not a checkbox', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('- [x]', '  ===', '', '[x]: guide.md'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const change = (await getRenameEdits(store, doc, lsp.Position.create(3, 1), 'Manual', workspace))?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines('- [x][Manual]', '  ===', '', '[Manual]: guide.md'));
		}));

		test('Reference rename should reject a different existing normalized key in either definition order', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'[New Label]: /wrong', '[old]: /right', '', '# [old]', '', '[also][New Label]',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			for (const line of [1, 3]) {
				assert.strictEqual(await getRenameEdits(store, doc, lsp.Position.create(line, 3), 'new  label', workspace), undefined);
			}
			assert.strictEqual(await getRenameEdits(store, doc, lsp.Position.create(0, 2), 'old', workspace), undefined);
			assert.ok(await getRenameEdits(store, doc, lsp.Position.create(0, 2), 'new  label', workspace));
		}));

		test('Reference rename should require a single valid label and respect escapes', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# [Guide]', '', '[New]: other.md', '[Guide]: guide.md'));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			for (const line of [0, 3]) {
				const pos = lsp.Position.create(line, 3);
				for (const key of ['New]Name', 'New[Name', 'New\\', 'New\\\\]Name', 'New\nName', ' \t', '^note']) {
					assert.strictEqual(await getRenameEdits(store, doc, pos, key, workspace), undefined, key);
				}
				for (const key of ['New\\]Name', 'New\\\\']) {
					const change = (await getRenameEdits(store, doc, pos, key, workspace))?.documentChanges?.[0];
					assert.ok(lsp.TextDocumentEdit.is(change));
					assert.strictEqual(doc.previewEdits(change.edits), joinLines(`# [Guide][${key}]`, '', '[New]: other.md', `[${key}]: guide.md`));
				}
			}
		}));

		test('Reference rename should not redirect linked ids or convert anchors into line links', withStore(async (store) => {
			for (const [text, link] of [
				['# [A][Manual]\n\n<span id="a"></span>', '[id](doc.md#a) [heading](doc.md#amanual)'],
				['# [42][Manual]', '[heading](doc.md#42manual)'],
			]) {
				const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('[old]: /a', '', text));
				const other = new InMemoryDocument(workspacePath('other.md'), link);
				const workspace = store.add(new InMemoryWorkspace([doc, other]));
				assert.strictEqual(await getRenameEdits(store, doc, lsp.Position.create(0, 2), 'Manual', workspace), undefined);
			}
		}));

		test('Reference rename should not rewrite line links that resemble heading slugs', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# [L][3]', '', '[old]: /a'));
			const other = new InMemoryDocument(workspacePath('other.md'), '[line](doc.md#L3)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			const edit = await getRenameEdits(store, doc, lsp.Position.create(2, 2), '3', workspace);
			assertEditsEqual(edit!, { uri: doc.$uri, edits: [lsp.TextEdit.replace(lsp.Range.create(2, 1, 2, 4), '3')] });
		}));

		test('Rename should update anchors when another label in a heading becomes a link', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'# [Guide] and [x][Manual]', '', '[Guide]: /home', '', '# Guide and x', '[jump](#guide-and-xmanual)',
			));
			const other = new InMemoryDocument(workspacePath('other.md'), '[other](doc.md#guide-and-x)');
			const workspace = store.add(new InMemoryWorkspace([doc, other]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 4 }, 'Manual', workspace);
			const changes = edit!.documentChanges!.filter(lsp.TextDocumentEdit.is);
			assert.strictEqual(doc.previewEdits(changes.find(change => change.textDocument.uri === doc.uri)!.edits),
				joinLines('# [Guide][Manual] and [x][Manual]', '', '[Manual]: /home', '', '# Guide and x', '[jump](#guide-and-x)'));
			assert.strictEqual(other.previewEdits(changes.find(change => change.textDocument.uri === other.uri)!.edits),
				'[other](doc.md#guide-and-x-1)');
		}));

		test('Rename should track Setext underlines and later anchors across multiline reference edits', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'[read][two', 'words]', '', '[title][two', 'words]', '===', '',
				'# [new][Manual]', '[jump](#newmanual)', '', '[two words]: /home',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 10, character: 2 }, 'Manual', workspace);
			const change = edit?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines(
				'[read][Manual]', '', '[title][Manual]', '===', '',
				'# [new][Manual]', '[jump](#new)', '', '[Manual]: /home',
			));
		}));

		test('Rename should preserve the displayed text of shortcut and collapsed references in headings', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'# [Guide]',
				'',
				'> See',
				'> [guide][]',
				'> ===',
				'',
				'[jump](#guide) [other](#seeguide)',
				'[Guide] [read][Guide]',
				'',
				'[Guide]: /home',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			for (const position of [lsp.Position.create(0, 4), lsp.Position.create(3, 4), lsp.Position.create(9, 2)]) {
				const edit = await getRenameEdits(store, doc, position, 'Manual', workspace);
				const change = edit!.documentChanges![0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), joinLines(
					'# [Guide][Manual]',
					'',
					'> See',
					'> [guide][Manual]',
					'> ===',
					'',
					'[jump](#guide) [other](#seeguide)',
					'[Manual] [read][Manual]',
					'',
					'[Manual]: /home',
				));
			}
		}));

		test('Rename should preserve image labels nested in heading links', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'# [![Guide]](/read) [![Guide][]][outer]', '', '[Guide]: /home', '[outer]: /more',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 2, character: 3 }, 'Manual', workspace);
			const change = edit?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines(
				'# [![Guide][Manual]](/read) [![Guide][Manual]][outer]', '', '[Manual]: /home', '[outer]: /more',
			));
		}));

		test('Rename on an unresolved reference outside a heading should leave heading text alone', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines('# API [v2]', '', '[v2] [see][v2]'));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 2, character: 2 }, 'v3', workspace);
			const change = edit!.documentChanges![0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines('# API [v2]', '', '[v3] [see][v3]'));
		}));

		test('Should rename each URI once, escaping only the HTML attribute', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'[x](<web-demo:a&b>)', '', '[ref]: <web-demo:a&b>', '', '<web-demo:a&b>',
				'<a href="web-demo:a&amp;b">open</a>',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const position = { line: 5, character: 12 };
			assert.strictEqual((await prepareRename(store, doc, position, workspace))?.placeholder, 'web-demo:a&b');
			const edit = await getRenameEdits(store, doc, position, 'web-demo:c&d', workspace);
			const change = edit?.documentChanges?.[0];
			assert.ok(lsp.TextDocumentEdit.is(change));
			assert.strictEqual(doc.previewEdits(change.edits), joinLines(
				'[x](<web-demo:c&d>)', '', '[ref]: <web-demo:c&d>', '', '<web-demo:c&d>',
				'<a href="web-demo:c&amp;d">open</a>',
			));
		}));

		test('Rename on reference should rename references and definition', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text][ref]`, // rename here
				`[other][ref]`,
				``,
				`[ref]: https://example.com`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 0, character: 8 }, 'new ref', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 10), 'new ref'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 11), 'new ref'),
					lsp.TextEdit.replace(lsp.Range.create(3, 1, 3, 4), 'new ref'),
				]
			});
		}));

		test('Rename on definition should rename references and definitions', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text][ref]`,
				`[other][ref]`,
				``,
				`[ref]: https://example.com`, // rename here
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const edit = await getRenameEdits(store, doc, { line: 3, character: 3 }, 'new ref', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 10), 'new ref'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 11), 'new ref'),
					lsp.TextEdit.replace(lsp.Range.create(3, 1, 3, 4), 'new ref'),
				]
			});
		}));

		test('Rename should match reference labels like definition lookup and preserve their edit ranges', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				'[text][ref ] [ REF ][] ![alt][Ref] [other]',
				'',
				'[ref ]: file.md',
				'[other]: file.md',
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			for (const position of [{ line: 0, character: 8 }, { line: 2, character: 2 }]) {
				const edit = await getRenameEdits(store, doc, position, 'new', workspace);
				const change = edit?.documentChanges?.[0];
				assert.ok(lsp.TextDocumentEdit.is(change));
				assert.strictEqual(doc.previewEdits(change.edits), joinLines(
					'[text][new ] [ new ][] ![alt][new] [other]',
					'',
					'[new]: file.md',
					'[other]: file.md',
				));
			}
		}));

		test('Rename on definition entry should rename header and references', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# a B c`,
				`[ref text][ref]`,
				`[direct](#a-b-c)`,
				`[ref]: #a-b-c`, // rename here
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const preparedInfo = await prepareRename(store, doc, { line: 3, character: 10 }, workspace);
			assert.strictEqual(preparedInfo!.placeholder, 'a B c');
			assertRangeEqual(preparedInfo!.range, lsp.Range.create(3, 8, 3, 13));

			const edit = await getRenameEdits(store, doc, { line: 3, character: 10 }, 'x Y z', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 7), 'x Y z'),
					lsp.TextEdit.replace(lsp.Range.create(2, 10, 2, 15), 'x-y-z'),
					lsp.TextEdit.replace(lsp.Range.create(3, 8, 3, 13), 'x-y-z'),
				]
			});
		}));

		test('Prepare rename should select the entire angle bracket definition fragment', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# Heading`,
				`[ref]: <#heading>`,
				`[text][ref]`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 1, character: 9 }, workspace);
			assert.strictEqual(info!.placeholder, 'Heading');
			assertRangeEqual(info!.range, lsp.Range.create(1, 9, 1, 16));
		}));

		test('Header rename should preserve angle bracket definition fragments', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# Heading`,
				`[ref]: <#heading>`,
				`[text][ref]`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 2 }, 'New Heading', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 2, 0, 9), 'New Heading'),
					lsp.TextEdit.replace(lsp.Range.create(1, 9, 1, 16), 'new-heading'),
				]
			});
		}));

		test('Rename should not be supported on link text', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`# Header`,
				`[text](#header)`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			await assert.rejects(prepareRename(store, doc, { line: 1, character: 2 }, workspace));
		}));

		test('Path rename should use file path as range', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text](./doc.md)`,
				`[ref]: ./doc.md`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 0, character: 10 }, workspace);
			assert.strictEqual(info!.placeholder, './doc.md');
			assertRangeEqual(info!.range, lsp.Range.create(0, 7, 0, 15));
		}));

		test('Path rename\'s range should excludes fragment', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text](./doc.md#some-header)`,
				`[ref]: ./doc.md#some-header`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 0, character: 10 }, workspace);
			assert.strictEqual(info!.placeholder, './doc.md');
			assertRangeEqual(info!.range, lsp.Range.create(0, 7, 0, 15));
		}));

		test('Path rename should update file and all refs', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text](./doc.md)`,
				`[ref]: ./doc.md`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, './sub/newDoc.md', workspace);
			assertEditsEqual(edit!, {
				originalUri: uri,
				newUri: workspacePath('sub', 'newDoc.md'),
			}, {
				uri: uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 15), './sub/newDoc.md'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 15), './sub/newDoc.md'),
				]
			});
		}));

		test('Path rename should keep scheme-like filenames local without changing the file name', withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), '[text](old.md#part)');
			const target = new InMemoryDocument(workspacePath('old.md'), '# Part');
			const workspace = store.add(new InMemoryWorkspace([doc, target]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 8 }, 'git+ssh:notes.md', workspace);
			assertEditsEqual(edit!, {
				originalUri: target.$uri,
				newUri: workspacePath('git+ssh:notes.md'),
			}, {
				uri: doc.$uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 18), './git+ssh:notes.md#part'),
				]
			});
		}));

		test('Path rename using absolute file path should anchor to workspace root', withStore(async (store) => {
			const uri = workspacePath('sub', 'doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text](/sub/doc.md)`,
				`[ref]: /sub/doc.md`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, '/newSub/newDoc.md', workspace);
			assertEditsEqual(edit!, {
				originalUri: uri,
				newUri: workspacePath('newSub', 'newDoc.md'),
			}, {
				uri: uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 18), '/newSub/newDoc.md'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 18), '/newSub/newDoc.md'),
				]
			});
		}));

		test('Path rename should use un-encoded paths as placeholder', withStore(async (store) => {
			const uri = workspacePath('sub', 'doc with spaces.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text](/sub/doc%20with%20spaces.md)`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 0, character: 10 }, workspace);
			assert.strictEqual(info!.placeholder, '/sub/doc with spaces.md');
		}));

		test('Path rename should handle paths with spaces', withStore(async (store) => {
			const uri = workspacePath('sub', 'doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text](/sub/doc.md)`,
				`[ref]: /sub/doc.md`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, '/NEW sub/new DOC.md', workspace);
			assertEditsEqual(edit!, {
				originalUri: uri,
				newUri: workspacePath('NEW sub', 'new DOC.md'),
			}, {
				uri: uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 18), '</NEW sub/new DOC.md>'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 18), '</NEW sub/new DOC.md>'),
				]
			});
		}));

		test('Path rename should work with unknown files', withStore(async (store) => {
			const uri1 = workspacePath('doc1.md');
			const doc1 = new InMemoryDocument(uri1, joinLines(
				`![img](/images/more/image.png)`,
				``,
				`[ref]: /images/more/image.png`,
			));

			const uri2 = workspacePath('sub', 'doc2.md');
			const doc2 = new InMemoryDocument(uri2, joinLines(
				`![img](/images/more/image.png)`,
			));

			const workspace = store.add(new InMemoryWorkspace([
				doc1,
				doc2
			]));

			const edit = await getRenameEdits(store, doc1, { line: 0, character: 10 }, '/img/test/new.png', workspace);
			assertEditsEqual(edit!,
				// Should not have file edits since the files don't exist here
				{
					uri: uri1, edits: [
						lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 29), '/img/test/new.png'),
						lsp.TextEdit.replace(lsp.Range.create(2, 7, 2, 29), '/img/test/new.png'),
					]
				},
				{
					uri: uri2, edits: [
						lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 29), '/img/test/new.png'),
					]
				});
		}));

		test('Path rename should use .md extension on extension-less link', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[text](/doc#header)`,
				`[ref]: /doc#other`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, '/new File', workspace);
			assertEditsEqual(edit!, {
				originalUri: uri,
				newUri: workspacePath('new File.md'), // Rename on disk should use file extension
			}, {
				uri: uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 18), '</new File#header>'), // Links should continue to use extension-less paths
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 17), '</new File#other>'),
				]
			});
		}));

		// TODO: fails on windows
		test.skip('Path rename should use correctly resolved paths across files', withStore(async (store) => {
			const uri1 = workspacePath('sub', 'doc.md');
			const doc1 = new InMemoryDocument(uri1, joinLines(
				`[text](./doc.md)`,
				`[ref]: ./doc.md`,
			));

			const uri2 = workspacePath('doc2.md');
			const doc2 = new InMemoryDocument(uri2, joinLines(
				`[text](./sub/doc.md)`,
				`[ref]: ./sub/doc.md`,
			));

			const uri3 = workspacePath('sub2', 'doc3.md');
			const doc3 = new InMemoryDocument(uri3, joinLines(
				`[text](../sub/doc.md)`,
				`[ref]: ../sub/doc.md`,
			));

			const uri4 = workspacePath('sub2', 'doc4.md');
			const doc4 = new InMemoryDocument(uri4, joinLines(
				`[text](/sub/doc.md)`,
				`[ref]: /sub/doc.md`,
			));

			const workspace = store.add(new InMemoryWorkspace([
				doc1, doc2, doc3, doc4,
			]));

			const edit = await getRenameEdits(store, doc1, { line: 0, character: 10 }, './new/new-doc.md', workspace);
			assertEditsEqual(edit!, {
				originalUri: uri1,
				newUri: workspacePath('sub', 'new', 'new-doc.md'),
			}, {
				uri: uri1, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 15), './new/new-doc.md'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 15), './new/new-doc.md'),
				]
			}, {
				uri: uri2, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 19), './sub/new/new-doc.md'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 19), './sub/new/new-doc.md'),
				]
			}, {
				uri: uri3, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 20), '../sub/new/new-doc.md'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 20), '../sub/new/new-doc.md'),
				]
			}, {
				uri: uri4, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 18), '/sub/new/new-doc.md'),
					lsp.TextEdit.replace(lsp.Range.create(1, 7, 1, 18), '/sub/new/new-doc.md'),
				]
			});
		}));

		test('Path rename should resolve on links without prefix', withStore(async (store) => {
			const uri1 = workspacePath('sub', 'doc.md');
			const doc1 = new InMemoryDocument(uri1, joinLines(
				`![text](sub2/doc3.md)`,
			));

			const uri2 = workspacePath('doc2.md');
			const doc2 = new InMemoryDocument(uri2, joinLines(
				`![text](sub/sub2/doc3.md)`,
			));

			const uri3 = workspacePath('sub', 'sub2', 'doc3.md');
			const doc3 = new InMemoryDocument(uri3, joinLines());

			const workspace = store.add(new InMemoryWorkspace([
				doc1, doc2, doc3
			]));

			const edit = await getRenameEdits(store, doc1, { line: 0, character: 10 }, 'sub2/cat.md', workspace);
			assertEditsEqual(edit!, {
				originalUri: workspacePath('sub', 'sub2', 'doc3.md'),
				newUri: workspacePath('sub', 'sub2', 'cat.md'),
			}, {
				uri: uri1, edits: [lsp.TextEdit.replace(lsp.Range.create(0, 8, 0, 20), 'sub2/cat.md')]
			}, {
				uri: uri2, edits: [lsp.TextEdit.replace(lsp.Range.create(0, 8, 0, 24), 'sub/sub2/cat.md')]
			});
		}));

		test('Rename on link should use header text as placeholder', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`### a B c ###`,
				`[text](#a-b-c)`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));
			const info = await prepareRename(store, doc, { line: 1, character: 10 }, workspace);
			assert.strictEqual(info!.placeholder, 'a B c');
			assertRangeEqual(info!.range, lsp.Range.create(1, 8, 1, 13));
		}));

		test('Rename on http uri should work', withStore(async (store) => {
			const uri1 = workspacePath('doc.md');
			const uri2 = workspacePath('doc2.md');
			const doc = new InMemoryDocument(uri1, joinLines(
				`[1](http://example.com)`,
				`[2]: http://example.com`,
				`<http://example.com>`,
			));

			const workspace = store.add(new InMemoryWorkspace([
				doc,
				new InMemoryDocument(uri2, joinLines(
					`[4](http://example.com)`
				))
			]));

			const edit = await getRenameEdits(store, doc, { line: 1, character: 10 }, 'https://example.com/sub', workspace);
			assertEditsEqual(edit!, {
				uri: uri1, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 22), 'https://example.com/sub'),
					lsp.TextEdit.replace(lsp.Range.create(1, 5, 1, 23), 'https://example.com/sub'),
					lsp.TextEdit.replace(lsp.Range.create(2, 1, 2, 19), 'https://example.com/sub'),
				]
			}, {
				uri: uri2, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 4, 0, 22), 'https://example.com/sub'),
				]
			});
		}));

		test('Rename on definition path should update all references to path', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[ref text][ref]`,
				`[direct](/file)`,
				`[ref]: /file`, // rename here
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));

			const preparedInfo = await prepareRename(store, doc, { line: 2, character: 10 }, workspace);
			assert.strictEqual(preparedInfo!.placeholder, '/file');
			assertRangeEqual(preparedInfo!.range, lsp.Range.create(2, 7, 2, 12));

			const edit = await getRenameEdits(store, doc, { line: 2, character: 10 }, '/newFile', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(1, 9, 1, 14), '/newFile'),
					lsp.TextEdit.replace(lsp.Range.create(2, 7, 2, 12), '/newFile'),
				]
			});
		}));

		test('Rename on definition path where file exists should also update file', withStore(async (store) => {
			const uri1 = workspacePath('doc.md');
			const doc1 = new InMemoryDocument(uri1, joinLines(
				`[ref text][ref]`,
				`[direct](/doc2)`,
				`[ref]: /doc2`, // rename here
			));

			const uri2 = workspacePath('doc2.md');
			const doc2 = new InMemoryDocument(uri2, joinLines());

			const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

			const preparedInfo = await prepareRename(store, doc1, { line: 2, character: 10 }, workspace);
			assert.strictEqual(preparedInfo!.placeholder, '/doc2');
			assertRangeEqual(preparedInfo!.range, lsp.Range.create(2, 7, 2, 12));

			const edit = await getRenameEdits(store, doc1, { line: 2, character: 10 }, '/new-doc', workspace);
			assertEditsEqual(edit!, {
				uri: uri1, edits: [
					lsp.TextEdit.replace(lsp.Range.create(1, 9, 1, 14), '/new-doc'),
					lsp.TextEdit.replace(lsp.Range.create(2, 7, 2, 12), '/new-doc'),
				]
			}, {
				originalUri: uri2,
				newUri: workspacePath('new-doc.md')
			});
		}));

		test('Rename on definition path header should update all references to header', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`[ref text][ref]`,
				`[direct](/file#header)`,
				`[ref]: /file#header`, // rename here
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));

			const preparedInfo = await prepareRename(store, doc, { line: 2, character: 16 }, workspace);
			assert.strictEqual(preparedInfo!.placeholder, 'header');
			assertRangeEqual(preparedInfo!.range, lsp.Range.create(2, 13, 2, 19));

			const edit = await getRenameEdits(store, doc, { line: 2, character: 16 }, 'New Header', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(1, 15, 1, 21), 'new-header'),
					lsp.TextEdit.replace(lsp.Range.create(2, 13, 2, 19), 'new-header'),
				]
			});
		}));

		test('Path rename should rename paths in html tags', withStore(async (store) => {
			const uri1 = workspacePath('doc1.md');
			const doc1 = new InMemoryDocument(uri1, joinLines(
				`![img](/images/more/image.png)`,
				``,
				`<img src="/images/more/image.png">`,
			));

			const uri2 = workspacePath('sub', 'doc2.md');
			const doc2 = new InMemoryDocument(uri2, joinLines(
				`<img src="/images/more/image.png">`,
			));

			const workspace = store.add(new InMemoryWorkspace([
				doc1,
				doc2
			]));

			const expectedEdits = [
				// Should not have file edits since the files don't exist here
				{
					uri: uri1, edits: [
						lsp.TextEdit.replace(lsp.Range.create(0, 7, 0, 29), '/img/test/new.png'),
						lsp.TextEdit.replace(lsp.Range.create(2, 10, 2, 32), '/img/test/new.png'),
					]
				},
				{
					uri: uri2, edits: [
						lsp.TextEdit.replace(lsp.Range.create(0, 10, 0, 32), '/img/test/new.png'),
					]
				}
			];

			{
				// Trigger on image path
				const edit = await getRenameEdits(store, doc1, { line: 0, character: 10 }, '/img/test/new.png', workspace);
				assertEditsEqual(edit!, ...expectedEdits);
			}
			{
				// Trigger on html tag path
				const edit = await getRenameEdits(store, doc1, { line: 2, character: 12 }, '/img/test/new.png', workspace);
				assertEditsEqual(edit!, ...expectedEdits);
			}
		}));

		test('Rename on angle bracket link should not add extra escapes', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`![text](<cat.gif>)`,
				``,
				`[def]: <cat.gif>`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, 'sp ace.gif', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 9, 0, 16), 'sp ace.gif'),
					lsp.TextEdit.replace(lsp.Range.create(2, 8, 2, 15), 'sp ace.gif'),
				]
			});
		}));

		test('Rename that adds unmatched parens should force angle bracket link', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`![text](cat.gif)`,
				`![text](<cat.gif>)`,
				``,
				`[def]: cat.gif`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));

			// Mismatched parens should force use of `<...>` links
			const mismatchedit = await getRenameEdits(store, doc, { line: 0, character: 10 }, 'open(.gif', workspace);
			assertEditsEqual(mismatchedit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 8, 0, 15), '<open(.gif>'),
					lsp.TextEdit.replace(lsp.Range.create(1, 9, 1, 16), 'open(.gif'),
					lsp.TextEdit.replace(lsp.Range.create(3, 7, 3, 14), '<open(.gif>'),
				]
			});

			// But we don't need this if the parens are matched
			const matchedEdit = await getRenameEdits(store, doc, { line: 0, character: 10 }, 'o(p)(e(n)).gif', workspace);
			assertEditsEqual(matchedEdit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 8, 0, 15), 'o(p)(e(n)).gif'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 17), 'o(p)(e(n)).gif'), // removes <...> from link
					lsp.TextEdit.replace(lsp.Range.create(3, 7, 3, 14), 'o(p)(e(n)).gif'),
				]
			});
		}));

		test('Rename should remove angle angle brackets from link if they are not needed', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`![text](cat.gif)`,
				`![text](<cat.gif>)`,
				``,
				`[def]: <cat.gif>`,
			));

			const workspace = store.add(new InMemoryWorkspace([doc]));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, 'n<ew>.gif', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 8, 0, 15), 'n<ew>.gif'),
					lsp.TextEdit.replace(lsp.Range.create(1, 8, 1, 17), 'n<ew>.gif'),
					lsp.TextEdit.replace(lsp.Range.create(3, 7, 3, 16), 'n<ew>.gif'),
				]
			});
		}));
	});

	suite('HTML id rename', () => {

		for (const [attribute, quote, separator] of [
			['data-id', '"', ' '],
			['aria-id', '\'', '\t'],
			['custom:id', '"', '  '],
		]) {
			for (const trigger of ['declaration', 'link']) {
				test(`Rename on ${trigger} should preserve preceding ${attribute} attribute`, withStore(async (store) => {
					const uri = workspacePath('doc.md');
					const declaration = `<div ${attribute}=${quote}preview${quote}${separator}id = ${quote}target${quote}></div>`;
					const idStart = declaration.indexOf('target');
					const doc = new InMemoryDocument(uri, joinLines(declaration, '', '[link](#target)'));
					const workspace = store.add(new InMemoryWorkspace([doc]));
					const position = trigger === 'declaration'
						? lsp.Position.create(0, idStart + 1)
						: lsp.Position.create(2, 9);

					const info = await prepareRename(store, doc, position, workspace);
					assert.ok(info);
					assertRangeEqual(info.range, trigger === 'declaration'
						? lsp.Range.create(0, idStart, 0, idStart + 6)
						: lsp.Range.create(2, 8, 2, 14));
					assert.strictEqual(info.placeholder, 'target');

					const edit = await getRenameEdits(store, doc, position, 'new-target', workspace);
					assert.ok(edit);
					assertEditsEqual(edit, {
						uri, edits: [
							lsp.TextEdit.replace(lsp.Range.create(0, idStart, 0, idStart + 6), 'new-target'),
							lsp.TextEdit.replace(lsp.Range.create(2, 8, 2, 14), 'new-target'),
						]
					});
					const textEdit = edit.documentChanges?.find(lsp.TextDocumentEdit.is);
					assert.ok(textEdit);
					assert.strictEqual(doc.previewEdits(textEdit.edits), joinLines(
						declaration.replace('target', 'new-target'), '', '[link](#new-target)'));
				}));
			}
		}

		for (const id of ['outer', 'inner']) {
			test(`Rename on ${id} html id should not affect the other element`, withStore(async (store) => {
				const text = joinLines(
					`<div data-id="preview" id=outer><span id="inner"></span></div>`,
					``,
					`[a](#outer) [b](#inner)`,
				);
				const doc = new InMemoryDocument(workspacePath('doc.md'), text);
				const workspace = store.add(new InMemoryWorkspace([doc]));
				const position = doc.positionAt(text.indexOf(id) + 1);
				const info = await prepareRename(store, doc, position, workspace);
				assert.strictEqual(info?.placeholder, id);

				const edit = await getRenameEdits(store, doc, position, 'renamed', workspace);
				const textEdit = edit?.documentChanges?.find(lsp.TextDocumentEdit.is);
				assert.ok(textEdit);
				assert.strictEqual(doc.previewEdits(textEdit.edits), text.replaceAll(id, 'renamed'));
			}));
		}

		test('Rename on html id should update id and all links to it', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`<div id="my-section"></div>`,
				``,
				`[link](#my-section)`,
				`[second](#my-section)`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 0, character: 10 }, workspace);
			assertRangeEqual(info!.range, lsp.Range.create(0, 9, 0, 19));
			assert.strictEqual(info!.placeholder, 'my-section');

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, 'new-section', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 9, 0, 19), 'new-section'),
					lsp.TextEdit.replace(lsp.Range.create(2, 8, 2, 18), 'new-section'),
					lsp.TextEdit.replace(lsp.Range.create(3, 10, 3, 20), 'new-section'),
				]
			});
		}));

		test('Rename on link to html id should update id and link', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`<span id="target"></span>`,
				``,
				`[link](#target)`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			const info = await prepareRename(store, doc, { line: 2, character: 10 }, workspace);
			assertRangeEqual(info!.range, lsp.Range.create(2, 8, 2, 14));
			assert.strictEqual(info!.placeholder, 'target');

			const edit = await getRenameEdits(store, doc, { line: 2, character: 10 }, 'new-target', workspace);
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 10, 0, 16), 'new-target'),
					lsp.TextEdit.replace(lsp.Range.create(2, 8, 2, 14), 'new-target'),
				]
			});
		}));

		test('Rename on html id should pick up links across files', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const otherUri = workspacePath('other.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`<div id="my-id"></div>`,
				``,
				`[link](#my-id)`,
			));

			const edit = await getRenameEdits(store, doc, { line: 0, character: 10 }, 'new-id', new InMemoryWorkspace([
				doc,
				new InMemoryDocument(otherUri, joinLines(
					`[text](#my-id)`, // Should not find this (different file, no path)
					`[text](./doc.md#my-id)`, // Should find this
					`[text](./doc#my-id)`, // And this
				))
			]));
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 9, 0, 14), 'new-id'),
					lsp.TextEdit.replace(lsp.Range.create(2, 8, 2, 13), 'new-id'),
				]
			}, {
				uri: otherUri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(1, 16, 1, 21), 'new-id'),
					lsp.TextEdit.replace(lsp.Range.create(2, 13, 2, 18), 'new-id'),
				]
			});
		}));

		test('Rename on link to html id in other file should update id and links', withStore(async (store) => {
			const uri = workspacePath('doc.md');
			const otherUri = workspacePath('other.md');
			const doc = new InMemoryDocument(uri, joinLines(
				`<span id="target"></span>`,
			));

			const otherDoc = new InMemoryDocument(otherUri, joinLines(
				`[text](./doc.md#target)`,
			));

			const edit = await getRenameEdits(store, otherDoc, { line: 0, character: 18 }, 'new-target', new InMemoryWorkspace([doc, otherDoc]));
			assertEditsEqual(edit!, {
				uri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 10, 0, 16), 'new-target'),
				]
			}, {
				uri: otherUri, edits: [
					lsp.TextEdit.replace(lsp.Range.create(0, 16, 0, 22), 'new-target'),
				]
			});
		}));
	});
});
