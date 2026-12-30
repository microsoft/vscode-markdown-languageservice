/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../config.js';
import { DiagnosticComputer, DiagnosticLevel, DiagnosticOptions, DiagnosticsManager } from '../languageFeatures/diagnostics.js';
import { MdLinkProvider } from '../languageFeatures/documentLinks.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { comparePosition } from '../types/position.js';
import { noopToken } from '../util/cancellation.js';
import { URI } from '../util/vscodeUri.js';
import { IWorkspace } from '../workspace.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryNotebookWorkspace, InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { assertRangeEqual, defaultDiagnosticsOptions, DisposableStore, joinLines, withStore, workspacePath, workspaceRoot } from './util.js';


async function getComputedDiagnostics(store: DisposableStore, doc: InMemoryDocument, workspace: IWorkspace, options: Partial<DiagnosticOptions> = {}): Promise<lsp.Diagnostic[]> {
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration({});
	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
	const computer = new DiagnosticComputer(config, workspace, linkProvider, tocProvider, nulLogger);
	return (
		await computer.compute(doc, getDiagnosticsOptions(options), noopToken)
	).diagnostics;
}

function getDiagnosticsOptions(options: Partial<DiagnosticOptions>): DiagnosticOptions {
	return { ...defaultDiagnosticsOptions, ...options, };
}

function assertDiagnosticsEqual(actual: readonly lsp.Diagnostic[], expectedRanges: readonly lsp.Range[]) {
	assert.strictEqual(actual.length, expectedRanges.length, 'Diagnostic count equal');

	for (let i = 0; i < actual.length; ++i) {
		assertRangeEqual(actual[i].range, expectedRanges[i], `Range ${i} to be equal`);
	}
}

function orderDiagnosticsByRange(diagnostics: Iterable<lsp.Diagnostic>): readonly lsp.Diagnostic[] {
	return Array.from(diagnostics).sort((a, b) => comparePosition(a.range.start, b.range.start));
}


suite('Diagnostic Computer', () => {
	test('Should report an undefined image reference in a linked heading', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), '# Project [![Build][img]](/read.md)');
		const workspace = store.add(new InMemoryWorkspace([doc, workspacePath('read.md')]));
		assertDiagnosticsEqual(await getComputedDiagnostics(store, doc, workspace), [lsp.Range.create(0, 20, 0, 23)]);
	}));

	test('A definition in prose should only satisfy a body reference, not an unresolved heading image', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'# Project [![Build][img]](read.md)', '', 'See [build][img]', '[img]: build.svg',
		));
		const workspace = store.add(new InMemoryWorkspace([doc, workspacePath('read.md'), workspacePath('build.svg')]));
		assertDiagnosticsEqual(await getComputedDiagnostics(store, doc, workspace), [lsp.Range.create(0, 20, 0, 23)]);
	}));

	test('Should not return any diagnostics for empty document', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`text`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assert.deepStrictEqual(diagnostics, []);
	}));

	test('Should distinguish a missing definition from a missing workspace folder', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'[a][ID](one.md) [missing]', '', '[id]: /target.md',
		));
		const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [lsp.Range.create(0, 17, 0, 24)]);
	}));

	test('Should generate diagnostic for link to file that does not exist', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[bad](/no/such/file.md)`,
			`[good](/doc.md)`,
			`[good-ref]: /doc.md`,
			`[bad-ref]: /no/such/file.md`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, { validateUnusedLinkDefinitions: DiagnosticLevel.ignore });
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(0, 6, 0, 22),
			lsp.Range.create(3, 11, 3, 27),
		]);
	}));

	test('Should generate diagnostics for links to header that does not exist in current file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[good](#good-header)`,
			`# Good Header`,
			`[bad](#no-such-header)`,
			`[good](#good-header)`,
			`[good-ref]: #good-header`,
			`[bad-ref]: #no-such-header`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, { validateUnusedLinkDefinitions: DiagnosticLevel.ignore });
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(2, 6, 2, 21),
			lsp.Range.create(5, 11, 5, 26),
		]);
	}));

	test('Should generate diagnostics for links to non-existent headers in other files', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`# My header`,
			`[good](#my-header)`,
			`[good](/doc1.md#my-header)`,
			`[good](doc1.md#my-header)`,
			`[good](/doc2.md#other-header)`,
			`[bad](/doc2.md#no-such-other-header)`,
		));

		const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(
			`# Other header`,
		));

		const diagnostics = await getComputedDiagnostics(store, doc1, new InMemoryWorkspace([doc1, doc2]));
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(5, 14, 5, 35),
		]);
	}));

	test('Should support links both with and without .md file extension', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`# My header`,
			`[good](#my-header)`,
			`[good](/doc.md#my-header)`,
			`[good](doc.md#my-header)`,
			`[good](/doc#my-header)`,
			`[good](doc#my-header)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should generate diagnostics for non-existent link reference', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[good link][good]`,
			`[bad link][no-such]`,
			``,
			`[good]: http://example.com`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(1, 11, 1, 18),
		]);
	}));

	test('Reference links should be case insensitive', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[good link][GoOd]`,
			``,
			`[gOoD]: http://example.com`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should validate relative files but not external scheme destinations', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'[repo](git+ssh://example.org/a) [a](web.v1://example.org/b) [b](web2://example.org/c) [c](x://example.org/d)',
			'[missing](./git+ssh:notes.md)',
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assert.deepStrictEqual(diagnostics.map(d => doc.getText(d.range)), ['./git+ssh:notes.md']);
	}));

	test('Should not generate diagnostics for email autolink', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`a <user@example.com> c`,
		));

		const diagnostics = await getComputedDiagnostics(store, doc1, new InMemoryWorkspace([doc1]));
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should not generate diagnostics for html tag that looks like an autolink', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`a <tag>b</tag> c`,
			`a <scope:tag>b</scope:tag> c`,
		));

		const diagnostics = await getComputedDiagnostics(store, doc1, new InMemoryWorkspace([doc1]));
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should allow ignoring invalid file link using glob', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[text](/no-such-file)`,
			`![img](/no-such-file)`,
			`[text]: /no-such-file`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1]));
		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/no-such-file'], validateUnusedLinkDefinitions: DiagnosticLevel.ignore });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should be able to disable fragment validation for external files', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`![i](/doc2.md#no-such)`,
		));
		const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(''));
		const workspace = new InMemoryWorkspace([doc1, doc2]);

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { validateMarkdownFileLinkFragments: DiagnosticLevel.ignore });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Disabling own fragment validation should also disable path fragment validation by default', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[b](#no-head)`,
			`![i](/doc2.md#no-such)`,
		));
		const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(''));
		const workspace = new InMemoryWorkspace([doc1, doc2]);

		{
			const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { validateFragmentLinks: DiagnosticLevel.ignore });
			assertDiagnosticsEqual(diagnostics, []);
		}
		{
			// But we should be able to override the default
			const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { validateFragmentLinks: DiagnosticLevel.ignore, validateMarkdownFileLinkFragments: DiagnosticLevel.warning });
			assertDiagnosticsEqual(diagnostics, [
				lsp.Range.create(1, 13, 1, 21),
			]);
		}
	}));

	test('ignoreLinks should allow skipping link to non-existent file', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[text](/no-such-file#header)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/no-such-file'] });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('ignoreLinks should not consider link fragment', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[text](/no-such-file#header)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/no-such-file'] });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('ignoreLinks should support globs', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`![i](/images/aaa.png)`,
			`![i](/images/sub/bbb.png)`,
			`![i](/images/sub/sub2/ccc.png)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/images/**/*.png'] });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('ignoreLinks should match missing reference labels without hiding other warnings', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'[TOC]',
			'[see][custom-note]',
			'[custom-tip][]',
			'[TOC][missing]',
			'[toc]',
			'[see][!NOTE]',
			'[x](missing.md)',
			'[x](#missing)',
			'[x](other.md#missing)',
		));
		const other = new InMemoryDocument(workspacePath('other.md'), '');
		const workspace = store.add(new InMemoryWorkspace([doc, other]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, { ignoreLinks: ['TOC', 'custom-*', '!NOTE'] });
		assertDiagnosticsEqual(orderDiagnosticsByRange(diagnostics), [
			lsp.Range.create(3, 6, 3, 13),
			lsp.Range.create(6, 4, 6, 14),
			lsp.Range.create(7, 4, 7, 12),
			lsp.Range.create(8, 12, 8, 20),
		]);
	}));

	test('ignoreLinks should treat a leading negative extglob as literal text', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			'[see][!(note)] [see][!NOTE] [missing] [x](other.md) [x](#missing)',
			String.raw`[see][!(note\|draft)] [y](!(docs)/a.png)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		const diagnostics = await getComputedDiagnostics(store, doc, workspace, {
			ignoreLinks: ['', '!(NOTE)', String.raw`!(NOTE\|DRAFT)`, '!(docs)/*.+(jpg|png)'],
		});
		assert.deepStrictEqual(orderDiagnosticsByRange(diagnostics).map(d => doc.getText(d.range)), ['!NOTE', 'missing', 'other.md', '#missing']);
	}));

	test('ignoreLinks should support ignoring header', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`![i](#no-such)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['#no-such'] });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('ignoreLinks should support ignoring header in file', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`![i](/doc2.md#no-such)`,
		));
		const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(''));
		const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

		{
			const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/doc2.md#no-such'] });
			assertDiagnosticsEqual(diagnostics, []);
		}
		{
			const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/doc2.md#*'] });
			assertDiagnosticsEqual(diagnostics, []);
		}
	}));

	test('ignoreLinks should support ignore header links if file is ignored', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`![i](/doc2.md#no-such)`,
		));
		const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(''));
		const workspace = new InMemoryWorkspace([doc1, doc2]);

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/doc2.md'] });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should not detect checkboxes as invalid links', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`- [x]`,
			`- [X]`,
			`- [ ]`,
			``,
			`* [x]`,
			`* [X]`,
			`* [ ]`,
			``,
			`+ [x]`,
			`+ [X]`,
			`+ [ ]`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { ignoreLinks: ['/doc2.md'] });
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should detect invalid links with titles', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[link](<no such.md> "text")`,
			`[link](<no such.md> 'text')`,
			`[link](<no such.md> (text))`,
			`[link](no-such.md "text")`,
			`[link](no-such.md 'text')`,
			`[link](no-such.md (text))`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(0, 8, 0, 18),
			lsp.Range.create(1, 8, 1, 18),
			lsp.Range.create(2, 8, 2, 18),
			lsp.Range.create(3, 7, 3, 17),
			lsp.Range.create(4, 7, 4, 17),
			lsp.Range.create(5, 7, 5, 17),
		]);
	}));

	test('Should generate diagnostics for non-existent header using file link to own file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('sub', 'doc.md'), joinLines(
			`[bad](doc.md#no-such)`,
			`[bad](doc#no-such)`,
			`[bad](/sub/doc.md#no-such)`,
			`[bad](/sub/doc#no-such)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(orderDiagnosticsByRange(diagnostics), [
			lsp.Range.create(0, 12, 0, 20),
			lsp.Range.create(1, 9, 1, 17),
			lsp.Range.create(2, 17, 2, 25),
			lsp.Range.create(3, 14, 3, 22),
		]);
	}));

	test('Own header link using file path link should be controlled by "validateMarkdownFileLinkFragments" instead of "validateFragmentLinks"', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('sub', 'doc.md'), joinLines(
			`[bad](doc.md#no-such)`,
			`[bad](doc#no-such)`,
			`[bad](/sub/doc.md#no-such)`,
			`[bad](/sub/doc#no-such)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, {
			validateFragmentLinks: DiagnosticLevel.ignore,
			validateMarkdownFileLinkFragments: DiagnosticLevel.warning,
		});
		assertDiagnosticsEqual(orderDiagnosticsByRange(diagnostics), [
			lsp.Range.create(0, 12, 0, 20),
			lsp.Range.create(1, 9, 1, 17),
			lsp.Range.create(2, 17, 2, 25),
			lsp.Range.create(3, 14, 3, 22),
		]);
	}));

	test('Should use filename without brackets for bracketed link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[link](<no such.md>)`,
			``,
			`[def]: <no such.md>`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, { validateUnusedLinkDefinitions: DiagnosticLevel.ignore });
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(0, 8, 0, 18),
			lsp.Range.create(2, 8, 2, 18),
		]);

		const [diag1, diag2] = diagnostics;
		assert.strictEqual(diag1.data.fsPath, workspacePath('no such.md').fsPath);
		assert.strictEqual(diag2.data.fsPath, workspacePath('no such.md').fsPath);
	}));

	test('Should not validate line number links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[link](#L1)`,
			`[link](doc1.md#L1)`,
			`[link](#L1,2)`,
			`[link](doc1.md#L1,2)`,
			`[link](#1)`,
			`[link](doc1.md#1)`,
			`[link](#1,2)`,
			`[link](doc1.md#1,2)`,
			`[link](#L1-L5)`,
			`[link](doc1.md#L1-L5)`,
			`[link](#1-5)`,
			`[link](doc1.md#1-5)`,
			`[link](#L1,2-L5,3)`,
			`[link](doc1.md#L1,2-L5,3)`,
			`[link](#1,2-5,3)`,
			`[link](doc1.md#1,2-5,3)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should generate diagnostics for unused link definitions', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[ref]`,
			`text`,
			`[ref]: http://example.com`,
			`[bad-ref]: http://example.com`,
			`text`,
			`[bad-ref2]: http://example.com`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(3, 0, 3, 29),
			lsp.Range.create(5, 0, 5, 30),
		]);
	}));

	test('Unused link definition diagnostic should span title', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[unused]: http://example.com "title"`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(0, 0, 0, 36),
		]);
	}));

	test('Should generate diagnostics for duplicate link definitions', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[def]: http://example.com`,
			`[other]: http://example.com`,
			`[def]: http://example.com/other`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, { validateUnusedLinkDefinitions: DiagnosticLevel.ignore });
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(0, 1, 0, 4),
			lsp.Range.create(2, 1, 2, 4),
		]);
	}));

	test('Should generate diagnostics for duplicate link definitions that differ in case or surrounding whitespace', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[def]: http://example.com`,
			`[other]: http://example.com`,
			`[DEF]: http://example.com/other`,
			`[ def ]: http://example.com/another`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, { validateUnusedLinkDefinitions: DiagnosticLevel.ignore });
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(0, 1, 0, 4),
			lsp.Range.create(2, 1, 2, 4),
			lsp.Range.create(3, 1, 3, 6),
		]);
	}));

	test('Should match duplicate definitions across whitespace and Unicode case variants', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[one][a b] [two][STRASSE]`,
			``,
			`[a  b]: https://example.com/1`,
			`[a\tb]: https://example.com/2`,
			`[stra\u00dfe]: https://example.com/3`,
			`[STRASSE]: https://example.com/4`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(2, 1, 2, 5),
			lsp.Range.create(3, 1, 3, 4),
			lsp.Range.create(4, 1, 4, 7),
			lsp.Range.create(5, 1, 5, 8),
		]);
	}));

	for (const [name, first, second] of [
		['composed and decomposed accents', 'caf\u00e9', 'cafe\u0301'],
		['dotless i and I', '\u0131', 'I'],
		['non-breaking and regular spaces', 'a\u00a0b', 'a b'],
	]) {
		test(`Should not report ${name} as duplicate definitions`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
				`[one][${first}] [two][${second}]`,
				``,
				`[${first}]: https://example.com/1`,
				`[${second}]: https://example.com/2`,
			));
			const workspace = store.add(new InMemoryWorkspace([doc]));

			assertDiagnosticsEqual(await getComputedDiagnostics(store, doc, workspace), []);
		}));
	}

	test('Should match references and definitions with non-breaking spaces at the edges', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`[link][\u00a0foo] [bar\u00a0] [baz\u00a0][]`,
			``,
			`[\u00a0foo]: https://example.com/1`,
			`[bar\u00a0]: https://example.com/2`,
			`[baz\u00a0]: https://example.com/3`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		assertDiagnosticsEqual(await getComputedDiagnostics(store, doc, workspace), []);
	}));

	test('Should not mark image reference as unused (#131)', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`text`,
			``,
			`![][cat]`,
			``,
			`[cat]: https://example.com/cat.png`,
		));

		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, {});
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should detect reference link shorthand with nested brackets', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`[[test]]`,
			``,
			`[test]: http://example.com`,
		));

		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, {});
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should detect reference links shorthand with escaped brackets', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			String.raw`[abc][\[test\]]`,
			String.raw`[\[test\]][]`,
			String.raw`[\[test\]]`,
			String.raw``,
			String.raw`[\[test\]]: http://example.com`,
		));

		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, {});
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test(`Should handle file names with '%' in the name`, withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[i](/a%20b.md)`, // These should fail since the file will be resolved to 'a b.md'
			`[i](a%20b.md)`,
			`[i](./a%20b.md)`,
			`[i](/a%2520b.md)`, // These should be resolved
			`[i](a%2520b.md)`,
			`[i](./a%2520b.md)`,
			`[i](<a b.md>)`, // This should also fail due since space should not resolve to a file name '%20'
		));
		const doc2 = new InMemoryDocument(workspacePath('a%20b.md'), joinLines(''));
		const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, {});
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(0, 4, 0, 13),
			lsp.Range.create(1, 4, 1, 12),
			lsp.Range.create(2, 4, 2, 14),
			lsp.Range.create(6, 5, 6, 11),
		]);
	}));

	test('Should not detect errors in inline code (#153)', withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			'- `[!xyz].js` `ab.js` `[^xyz].js` `[!x-z].js`。',
		));

		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace, {});
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should support angle bracket links with spaces in fragment', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc space1.md'), joinLines(
			`[i](<doc space2.md>)`,
			`[i](<doc space2.md#fr agment>)`,
			`[i](<#fr agment>)`,
			``,
			'# FR agment',

		));
		const doc2 = new InMemoryDocument(workspacePath('doc space2.md'), joinLines(
			'# FR agment',
		));
		const workspace = new InMemoryWorkspace([doc1, doc2]);

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, {});
		assertDiagnosticsEqual(diagnostics, []);
	}));
});


suite('Diagnostic Manager', () => {
	function createManager(store: DisposableStore, workspace: InMemoryWorkspace) {
		const engine = createNewMarkdownEngine();
		const config = getLsConfiguration({});
		const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
		const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
		return store.add(new DiagnosticsManager(config, workspace, linkProvider, tocProvider, nulLogger));
	}

	test('Should not re-stat files on simple edits', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`![i](/nosuch.png)`,
			`[ref]`,
		));
		const workspace = new InMemoryWorkspace([doc1]);

		const manager = createManager(store, workspace);
		const options = getDiagnosticsOptions({});

		const firstRequest = await manager.computeDiagnostics(doc1, options, noopToken);
		assertDiagnosticsEqual(firstRequest as lsp.Diagnostic[], [
			lsp.Range.create(0, 5, 0, 16),
			lsp.Range.create(1, 1, 1, 4),
		]);
		assert.strictEqual(workspace.statCallList.length, 1);

		await manager.computeDiagnostics(doc1, options, noopToken);
		assert.strictEqual(workspace.statCallList.length, 1);

		// Edit doc
		doc1.replaceContents(joinLines(
			`![i](/nosuch.png)`,
			`[ref]`,
			`[ref]: http://example.com`
		));
		workspace.updateDocument(doc1);

		const thirdRequest = await manager.computeDiagnostics(doc1, options, noopToken);
		assertDiagnosticsEqual(thirdRequest as lsp.Diagnostic[], [
			lsp.Range.create(0, 5, 0, 16),
		]);

		await manager.computeDiagnostics(doc1, options, noopToken);
		// The file hasn't changed so we should not have re-stated it
		assert.strictEqual(workspace.statCallList.length, 1);
	}));

	test(`File delete should revalidate diagnostics`, withStore(async (store) => {
		const otherUri = workspacePath('other.png');
		const doc1 = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`![i](/other.png)`,
		));
		const workspace = new InMemoryWorkspace([doc1, otherUri]);

		const manager = createManager(store, workspace);
		const options = getDiagnosticsOptions({});

		const firstRequest = await manager.computeDiagnostics(doc1, options, noopToken);
		assertDiagnosticsEqual(firstRequest as lsp.Diagnostic[], []);

		// Trigger watcher change
		workspace.triggerFileDelete(otherUri);

		const thirdRequest = await manager.computeDiagnostics(doc1, options, noopToken);
		assertDiagnosticsEqual(thirdRequest as lsp.Diagnostic[], [
			lsp.Range.create(0, 5, 0, 15),
		]);
	}));

	test('Should support links both with and without .md file extension (with dot in file name, #153094)', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.test.md'), joinLines(
			`# My header`,
			`[good](#my-header)`,
			`[good](/doc.test.md#my-header)`,
			`[good](doc.test.md#my-header)`,
			`[good](/doc.test#my-header)`,
			`[good](doc.test#my-header)`,
		));

		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test(`Should resolve '/' relative to longest workspace root in multiroot workspace`, withStore(async (store) => {
		const docUri = workspacePath('doc.md');
		const doc = new InMemoryDocument(docUri, joinLines(
			`![img](/sub/img.png)`
		));

		const subDocUri = workspacePath('sub', 'doc.md');
		const subDoc = new InMemoryDocument(subDocUri, joinLines(
			`![img](/img.png)`
		));
		const workspace = store.add(new InMemoryWorkspace(
			[doc, subDoc, workspacePath('sub', 'img.png')],
			{ roots: [workspaceRoot, workspacePath('sub')] },
		));

		{
			const diagnostics = await getComputedDiagnostics(store, doc, workspace);
			assertDiagnosticsEqual(diagnostics, []);
		}
		{
			const diagnostics = await getComputedDiagnostics(store, subDoc, workspace);
			assertDiagnosticsEqual(diagnostics, []);
		}
	}));

	test('Should treat fragment links to self as marking file as existing', withStore(async (store) => {
		// Here we create a document that references itself using a link
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`# header`,
			`[link](#header)`
		));
		const workspace = new InMemoryWorkspace([doc1]);

		const manager = createManager(store, workspace);
		const options = getDiagnosticsOptions({});

		const firstRequest = await manager.computeDiagnostics(doc1, options, noopToken);
		assertDiagnosticsEqual(firstRequest as lsp.Diagnostic[], []);
		assert.strictEqual(workspace.statCallList.length, 0);

		// Now we open a second document that links to the first
		const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(
			`[text](./doc1.md#header)`
		));
		workspace.createDocument(doc2);

		const secondRequest = await manager.computeDiagnostics(doc2, options, noopToken);
		assertDiagnosticsEqual(secondRequest as lsp.Diagnostic[], []);
		assert.strictEqual(workspace.statCallList.length, 0);
	}));
});

suite('Diagnostic Computer — HTML id anchors', () => {

	test('Should skip sibling cells without local fragments to validate', withStore(async (store) => {
		const uri = URI.parse('vscode-notebook-cell:/notes.ipynb');
		const sibling = new InMemoryDocument(uri.with({ fragment: 'one' }), '# Target');
		const doc = new InMemoryDocument(uri.with({ fragment: 'two' }), '[top](#) [line](#L3) [web](https://example.com)');
		const workspace = store.add(new InMemoryNotebookWorkspace([doc, sibling]));
		workspace.getContainingDocument = () => assert.fail('Unexpected notebook lookup');
		assertDiagnosticsEqual(await getComputedDiagnostics(store, doc, workspace), []);
	}));

	test('Should validate fragment links against headings and HTML ids in sibling cells', withStore(async (store) => {
		const uri = URI.parse('vscode-notebook-cell:/notes.ipynb');
		const first = new InMemoryDocument(uri.with({ fragment: 'one' }), joinLines('# Target', '', '<span id="anchor"></span>'));
		const second = new InMemoryDocument(uri.with({ fragment: 'two' }), joinLines('[go](#target)', '[go](#anchor)', '[go](#missing)'));
		const workspace = store.add(new InMemoryNotebookWorkspace([first, second]));
		assertDiagnosticsEqual(await getComputedDiagnostics(store, second, workspace), [lsp.Range.create(2, 5, 2, 13)]);
	}));

	test('Should not generate diagnostic for link to HTML id in own file', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`<div id="my-target"></div>`,
			``,
			`[link](#my-target)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should recognize an unquoted HTML id after a quoted data-id', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`<div data-id="preview" id=target></div>`,
			``,
			`[link](#target)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));
		assertDiagnosticsEqual(await getComputedDiagnostics(store, doc, workspace), []);
	}));

	test('Should still generate diagnostic for link to non-existent fragment even with HTML ids present', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`<div id="my-target"></div>`,
			``,
			`[good](#my-target)`,
			`[bad](#no-such-target)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(3, 6, 3, 21),
		]);
	}));

	test('Should not generate diagnostic for link to HTML id in code block', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`~~~`,
			`<div id="my-target"></div>`,
			`~~~`,
			`[bad](#my-target)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(3, 6, 3, 16),
		]);
	}));

	test('Should not generate diagnostic for link to HTML id in other file', withStore(async (store) => {
		const doc1 = new InMemoryDocument(workspacePath('doc1.md'), joinLines(
			`[good](doc2.md#my-target)`,
			`[bad](doc2.md#no-such-target)`,
		));
		const doc2 = new InMemoryDocument(workspacePath('doc2.md'), joinLines(
			`<span id="my-target">content</span>`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc1, doc2]));

		const diagnostics = await getComputedDiagnostics(store, doc1, workspace, { validateMarkdownFileLinkFragments: DiagnosticLevel.warning });
		assertDiagnosticsEqual(diagnostics, [
			lsp.Range.create(1, 13, 1, 28),
		]);
	}));

	test('Should not generate diagnostic for link to header that also has an HTML id', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`# My Header`,
			``,
			`<div id="my-header"></div>`,
			``,
			`[good](#my-header)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, []);
	}));

	test('Should not generate diagnostic for link to HTML id with single quotes', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('doc.md'), joinLines(
			`<div id='my-target'></div>`,
			``,
			`[link](#my-target)`,
		));
		const workspace = store.add(new InMemoryWorkspace([doc]));

		const diagnostics = await getComputedDiagnostics(store, doc, workspace);
		assertDiagnosticsEqual(diagnostics, []);
	}));
});
