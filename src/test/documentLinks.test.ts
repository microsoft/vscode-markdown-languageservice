/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../config.js';
import { MdLinkComputer, MdLinkProvider } from '../languageFeatures/documentLinks.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { HrefKind, InternalHref, MdLink, MdLinkKind } from '../types/documentLink.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { noopToken } from '../util/cancellation.js';
import { URI } from '../util/vscodeUri.js';
import { ContainingDocumentContext, IWorkspace } from '../workspace.js';
import { createNewMarkdownEngine } from './engine.js';
import { InMemoryWorkspace } from './inMemoryWorkspace.js';
import { nulLogger } from './nulLogging.js';
import { assertRangeEqual, joinLines, workspacePath } from './util.js';


suite('Link computer', () => {

	function getLinksForText(fileContents: string): Promise<MdLink[]> {
		const doc = new InMemoryDocument(workspacePath('test.md'), fileContents);
		const workspace = new InMemoryWorkspace([doc]);
		return getLinks(doc, workspace);
	}

	function getLinks(doc: InMemoryDocument, workspace: IWorkspace): Promise<MdLink[]> {
		const engine = createNewMarkdownEngine();
		const linkProvider = new MdLinkComputer(engine, workspace);
		return linkProvider.getAllLinks(doc, noopToken);
	}

	function assertLinksEqual(actualLinks: readonly MdLink[], expected: ReadonlyArray<lsp.Range | { readonly range: lsp.Range; readonly sourceText: string }>) {
		assert.strictEqual(actualLinks.length, expected.length, 'Link counts should match');

		for (let i = 0; i < actualLinks.length; ++i) {
			const exp = expected[i];
			if ('range' in exp) {
				assertRangeEqual(actualLinks[i].source.hrefRange, exp.range, `Range ${i} to be equal`);
				assert.strictEqual(actualLinks[i].source.hrefText, exp.sourceText, `Source text ${i} to be equal`);
			} else {
				assertRangeEqual(actualLinks[i].source.hrefRange, exp, `Range ${i} to be equal`);
			}
		}
	}

	test('Should not return anything for empty document', async () => {
		const links = await getLinksForText('');
		assertLinksEqual(links, []);
	});

	test('Should not return anything for simple document without links', async () => {
		const links = await getLinksForText(joinLines(
			'# a',
			'fdasfdfsafsa',
		));
		assertLinksEqual(links, []);
	});

	test('Should detect basic http links', async () => {
		const links = await getLinksForText('a [b](https://example.com) c');
		assertLinksEqual(links, [
			lsp.Range.create(0, 6, 0, 25)
		]);
	});

	test('Should detect basic workspace links', async () => {
		{
			const links = await getLinksForText('a [b](./file) c');
			assertLinksEqual(links, [
				lsp.Range.create(0, 6, 0, 12)
			]);
		}
		{
			const links = await getLinksForText('a [b](file.png) c');
			assertLinksEqual(links, [
				lsp.Range.create(0, 6, 0, 14)
			]);
		}
	});

	test('Should detect links with title', async () => {
		const links = await getLinksForText('a [b](https://example.com "abc") c');
		assertLinksEqual(links, [
			lsp.Range.create(0, 6, 0, 25)
		]);
	});

	for (const title of ['"title"', `'title'`, '(title)']) {
		for (const prefix of [`a [${title}](file.md `, `a [text](file${title}.md `]) {
			test(`Should locate the title ${title} after the link destination in ${prefix}`, async () => {
				const links = await getLinksForText(`${prefix}${title}) b`);
				assert.strictEqual(links.length, 1);
				assert.ok(links[0].source.titleRange);
				assertRangeEqual(links[0].source.titleRange, lsp.Range.create(0, prefix.length, 0, prefix.length + title.length));
			});
		}
	}

	test('Should handle links with escaped characters in name (#35245)', async () => {
		const links = await getLinksForText('a [b\\]](./file)');
		assertLinksEqual(links, [
			lsp.Range.create(0, 8, 0, 14)
		]);
	});

	test('Should keep nested optional parameters in the label, not as references (#96)', async () => {
		const text = '### [fs.openSync(path[,flags[,mode]])](https://nodejs.org/api/fs.html#fsopensyncpath-flags-mode)';
		const links = await getLinksForText(text);
		assertLinksEqual(links, [lsp.Range.create(0, 39, 0, 95)]);
		assertRangeEqual(links[0].source.range, lsp.Range.create(0, 4, 0, 96));
	});

	test('Should balance label and destination delimiters without consuming the next link', async () => {
		const links = await getLinksForText(joinLines(
			'[a [b [c]] `]`](a(b(c)).md "see [title]")[next](next.md)',
			'[unclosed [inner](inner.md) [broken](a(b [last](last.md)',
			String.raw`\\[even](even.md) \\\[odd](odd.md)`,
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['a(b(c)).md', 'next.md', 'inner.md', 'last.md', 'even.md']);
	});

	test('Should keep image and reference targets inside deeply nested labels', async () => {
		const links = await getLinksForText('[a [b [c]] ![pic [alt]](img.png)](outer.md) [a [b [c]]][missing]');
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['outer.md', 'img.png', 'missing']);
	});

	test('Should only use defined shortcuts inside the alt text of standalone and linked images', async () => {
		const links = await getLinksForText(joinLines(
			'![[name]](one.png) [![see [ref]](two.png)](page.md)',
			'',
			'[ref]: ref.md',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['one.png', 'page.md', 'two.png', 'ref', 'ref.md']);
	});

	test('Only a resolved image should shield an outer link from links in its alt text', async () => {
		for (const [suffix, rendered] of [['', false], ['[missing]', false], ['(bad url)', false], ['[img]', true], ['(pic.png)', true]] as const) {
			const links = await getLinksForText(`[outer ![[inner](i)]${suffix}](outer.md)\n\n[img]: pic.png`);
			assert.strictEqual(links.some(link => link.source.hrefText === 'outer.md'), rendered, suffix);
		}
	});

	test('Should only recognize callout-like and multiline shortcuts with definitions', async () => {
		const links = await getLinksForText(joinLines(
			'[!NOTE] [!TIP] [two', 'words] [other', 'text]', '', '[!note]: note.md', '[two words]: other.md',
		));
		assert.deepStrictEqual(links.filter(link => link.href.kind === HrefKind.Reference).map(link => link.source.hrefText), ['!NOTE', 'two\nwords']);
	});

	test('Should not complete a label across Markdown blocks', async () => {
		const links = await getLinksForText(joinLines(
			'[before', '# Heading', '](wrong.md)',
			'[before', '~~~', 'code', '~~~', '](wrong.md)',
			'[same', 'paragraph](ok.md)',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['ok.md']);
	});

	test('Should not consume the next block as a destination, title or reference', async () => {
		for (const text of [
			'[a](\n\n[b](c(d)))',
			'[a](file.md "start\n# [b](c(d)) end")',
			'[a][start\n\nend] [b](c(d))',
		]) {
			const links = await getLinksForText(text);
			assert.deepStrictEqual(links.filter(link => link.href.kind !== HrefKind.Reference).map(link => link.source.hrefText), ['c(d)']);
			assert.ok(!links.some(link => link.source.range.start.line !== link.source.range.end.line));
		}
	});

	test('Should keep titles opaque to code spans, including escaped line breaks', async () => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[x](a "`") [`b`](b)',
			'[y](c "line one\\',
			'line two")',
		));
		const links = await getLinks(doc, new InMemoryWorkspace([doc]));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['a', 'b', 'c']);
		assert.strictEqual(doc.getText(links[2].source.titleRange), '"line one\\\nline two"');
	});

	test('Should match backtick runs by length only within the same block', async () => {
		const links = await getLinksForText(joinLines(
			'text `` [one](one) ` [hidden](bad) ` [two](two)',
			'',
			'text `` [hidden](bad) ` `` [three](three)',
			'text \\`` [hidden](bad) ` [four](four)',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['one', 'two', 'three', 'four']);
	});

	test('Should not use bracketed code or nested labels as shortcut or collapsed references', async () => {
		const links = await getLinksForText(joinLines(
			'Read [`arr[0]`] first. [`arr[0]`][] [`arr[0]`][array]',
			'!['.repeat(2000) + 'x' + '][]'.repeat(2000),
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['array', 'x']);
	});

	test('Should prefer a defined inner reference and treat the following label as a shortcut', async () => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[outer [IN]][missing] [x [b][c]][d] [a [b](c.md) d][ref]',
			'',
			'[in]: doc.md', '[c]: c.md', '[d]: d.md', '[ref]: ref.md',
		));
		const links = await getLinks(doc, new InMemoryWorkspace([doc]));
		assert.deepStrictEqual(links.filter(link => link.kind === MdLinkKind.Link).map(link => doc.getText(link.source.range)),
			['[b](c.md)', '[IN]', '[missing]', '[b][c]', '[d]', '[ref]']);
	});

	test('Should prefer a resolved reference over an overlapping inline link', async () => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[a][id](one) ![b][id](two) [c][missing](three) [d [x](inner)][id](four)',
			'',
			'[id]: target.md',
		));
		const links = await getLinks(doc, new InMemoryWorkspace([doc]));
		assert.deepStrictEqual(links.filter(link => link.kind === MdLinkKind.Link).map(link => doc.getText(link.source.range)),
			['[missing](three)', '[x](inner)', '[id](four)', '[a][id]', '![b][id]']);
	});

	test('Should resolve chained references from the first matching pair', async () => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[one][two][three] [one][three][four] ![one][two][three][four]',
			'',
			'[one]: one.md', '[three]: three.md', '[four]: four.md',
		));
		const links = await getLinks(doc, new InMemoryWorkspace([doc]));
		const refs = links.filter(link => link.href.kind === HrefKind.Reference);
		assert.deepStrictEqual(refs.map(link => doc.getText(link.source.range)),
			['[two][three]', '[one][three]', '[four]', '[two][three]', '[four]']);
		assert.deepStrictEqual(refs.map(link => doc.getText(link.source.hrefRange)),
			['three', 'three', 'four', 'three', 'four']);
	});

	test('Should retain missing pairs and let a trailing shortcut prevent an enclosing link', async () => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[a][missing][b][other] [![picture][img][page]](outer.md)',
			'',
			'[img]: image.png', '[page]: page.md',
		));
		const links = await getLinks(doc, new InMemoryWorkspace([doc]));
		assert.deepStrictEqual(links.filter(link => link.kind === MdLinkKind.Link).map(link => doc.getText(link.source.range)),
			['[a][missing]', '[b][other]', '![picture][img]', '[page]']);
	});

	test('Should treat Unicode spaces as part of the destination, not title separators', async () => {
		const links = await getLinksForText('[a](file\u00a0"name") [b](\u2003file\u2003) [c](\tfile\u00a0\t"title")');
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['file\u00a0"name"', '\u2003file\u2003', 'file\u00a0']);
		assert.deepStrictEqual(links.map(link => !!link.source.titleRange), [false, false, true]);
		const [external] = await getLinksForText('[a](\u00a0https://example.org)');
		assert.strictEqual(external.href.kind, HrefKind.External);
		assert.strictEqual(external.href.rawTarget, 'https://example.org');
	});

	test('Should handle links with balanced parens', async () => {
		{
			const links = await getLinksForText('a [b](https://example.com/a()c) c');
			assertLinksEqual(links, [
				lsp.Range.create(0, 6, 0, 30)
			]);
		}
		{
			const links = await getLinksForText('a [b](https://example.com/a(b)c) c');
			assertLinksEqual(links, [
				lsp.Range.create(0, 6, 0, 31)
			]);
		}
		{
			// #49011
			const links = await getLinksForText('[A link](http://ThisUrlhasParens/A_link(in_parens))');
			assertLinksEqual(links, [
				lsp.Range.create(0, 9, 0, 50)
			]);
		}
	});

	test('Should ignore bracketed text inside link title (#150921)', async () => {
		{
			const links = await getLinksForText('[some [inner] in title](link)');
			assertLinksEqual(links, [
				lsp.Range.create(0, 24, 0, 28),
			]);
		}
		{
			const links = await getLinksForText('[some [inner] in title](<link>)');
			assertLinksEqual(links, [
				lsp.Range.create(0, 25, 0, 29),
			]);
		}
		{
			const links = await getLinksForText('[some [inner with space] in title](link)');
			assertLinksEqual(links, [
				lsp.Range.create(0, 35, 0, 39),
			]);
		}
		{
			const links = await getLinksForText(joinLines(
				`# h`,
				`[[a]](http://example.com)`,
			));
			assertLinksEqual(links, [
				lsp.Range.create(1, 6, 1, 24),
			]);
		}
	});

	test('Should handle two links without space', async () => {
		const links = await getLinksForText('a ([test](test)[test2](test2)) c');
		assertLinksEqual(links, [
			lsp.Range.create(0, 10, 0, 14),
			lsp.Range.create(0, 23, 0, 28)
		]);
	});

	test('should handle hyperlinked images (#49238)', async () => {
		{
			const links = await getLinksForText('[![alt text](image.jpg)](https://example.com)');
			assertLinksEqual(links, [
				lsp.Range.create(0, 25, 0, 44),
				lsp.Range.create(0, 13, 0, 22),
			]);
		}
		{
			const links = await getLinksForText('[![a]( whitespace.jpg )]( https://whitespace.com )');
			assertLinksEqual(links, [
				lsp.Range.create(0, 26, 0, 48),
				lsp.Range.create(0, 7, 0, 21),
			]);
		}
		{
			const links = await getLinksForText('[![a](img1.jpg)](file1.txt) text [![a](img2.jpg)](file2.txt)');
			assertLinksEqual(links, [
				lsp.Range.create(0, 17, 0, 26),
				lsp.Range.create(0, 6, 0, 14),
				lsp.Range.create(0, 50, 0, 59),
				lsp.Range.create(0, 39, 0, 47),
			]);
		}
	});

	test('Should not find empty reference link', async () => {
		{
			const links = await getLinksForText('[][]');
			assertLinksEqual(links, []);
		}
		{
			const links = await getLinksForText('[][cat]');
			assertLinksEqual(links, []);
		}
	});

	test('Should find image reference links', async () => {
		const links = await getLinksForText('![][cat]');
		assertLinksEqual(links, [
			lsp.Range.create(0, 4, 0, 7),
		]);
	});

	test('Should find inline image reference links', async () => {
		const links = await getLinksForText('ab ![][cat] d');
		assertLinksEqual(links, [
			lsp.Range.create(0, 7, 0, 10),
		]);
	});

	test('Should not consider link references starting with ^ character valid (#107471)', async () => {
		const links = await getLinksForText('[^reference]: https://example.com');
		assertLinksEqual(links, []);
	});

	test('Should find definitions links with spaces in angle brackets (#136073)', async () => {
		const links = await getLinksForText(joinLines(
			'[a]: <b c>',
			'[b]: <cd>',
		));

		assertLinksEqual(links, [
			{ range: lsp.Range.create(0, 6, 0, 9), sourceText: 'b c' },
			{ range: lsp.Range.create(1, 6, 1, 8), sourceText: 'cd' },
		]);
	});

	test('Should find a definition immediately after a rejected multiline candidate', async () => {
		const links = await getLinksForText(joinLines(
			'    [code]:',
			'  [ref]: target.md',
		));
		assertLinksEqual(links, [
			{ range: lsp.Range.create(1, 9, 1, 18), sourceText: 'target.md' },
		]);
	});

	test('Should locate the exact destination in empty and nonbreaking-space definitions', async () => {
		const links = await getLinksForText(joinLines(
			'[empty]: <> "Title"',
			'[guide]:\u00a0docs.md',
		));
		assertLinksEqual(links, [
			{ range: lsp.Range.create(0, 10, 0, 10), sourceText: '' },
			{ range: lsp.Range.create(1, 9, 1, 16), sourceText: 'docs.md' },
		]);
	});

	test('Should only find one link for definition (#141285)', async () => {
		const links = await getLinksForText(joinLines(
			'[Works]: https://example.com',
		));

		assertLinksEqual(links, [
			{ range: lsp.Range.create(0, 9, 0, 28), sourceText: 'https://example.com' },
		]);
	});

	test('Should find link with space in definition name', async () => {
		const links = await getLinksForText(joinLines(
			'[my ref]: https://example.com',
		));

		assertLinksEqual(links, [
			{ range: lsp.Range.create(0, 10, 0, 29), sourceText: 'https://example.com' },
		]);
	});

	test('Should find reference link shorthand (#141285)', async () => {
		const links = await getLinksForText(joinLines(
			'[ref]',
			'[ref]: https://example.com',
		));
		assertLinksEqual(links, [
			{ range: lsp.Range.create(0, 1, 0, 4), sourceText: 'ref' },
			{ range: lsp.Range.create(1, 7, 1, 26), sourceText: 'https://example.com' },
		]);
	});

	test('Should not find link for unclosed bracket ', async () => {
		const links = await getLinksForText(joinLines(
			`[unclosed`,
			``,
			`[ref]: https://example.com`,
		));
		assertLinksEqual(links, [
			{ range: lsp.Range.create(2, 7, 2, 26), sourceText: 'https://example.com' },
		]);
	});

	test('Should not find reference link shorthand when prefixed with ! (#164)', async () => {
		const links = await getLinksForText(joinLines(
			'[!note]',
			'[!anything]',
		));
		assertLinksEqual(links, []);
	});

	test('Should find reference link with space in reference name', async () => {
		const links = await getLinksForText(joinLines(
			'[text][my ref]',
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 7, 0, 13),
		]);
	});

	test('Should find reference link shorthand using empty closing brackets (#141285)', async () => {
		const links = await getLinksForText(joinLines(
			'[ref][]',
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 1, 0, 4),
		]);
	});

	test('Should find reference link shorthand using space in reference name', async () => {
		const links = await getLinksForText(joinLines(
			'[my ref][]',
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 1, 0, 7),
		]);
	});

	test('Should find reference link shorthand for link with space in label (#141285)', async () => {
		const links = await getLinksForText(joinLines(
			'[ref with space]',
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 1, 0, 15),
		]);
	});

	test('Should not include reference links with escaped leading brackets', async () => {
		const links = await getLinksForText(joinLines(
			`\\[bad link][good]`,
			`\\[good]`,
			`[good]: http://example.com`,
		));
		assertLinksEqual(links, [
			lsp.Range.create(2, 8, 2, 26) // Should only find the definition
		]);
	});

	test('Should not include links with escaped leading characters (#15)', async () => {
		const links = await getLinksForText(joinLines(
			`\\[text](http://example.com)`,
			`\\<http://example.com>`,
			``,
			`\\[def]: http://example.com`,
		));
		assertLinksEqual(links, []);
	});

	test('Should find angle bracket link in escaped link (#15)', async () => {
		// Somewhat contrived example, but it's valid markdown and the auto links should be found
		const links = await getLinksForText(joinLines(
			`\\[text](<http://example.com>)`,
			``,
			`\\[text]: <http://example.com>`,
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 9, 0, 27),
			lsp.Range.create(2, 10, 2, 28),
		]);
	});

	test('Should ignore links in parser-identified front matter but not in the body', async () => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'---',
			'categories: [one, two]',
			'tags: [tag]',
			'---',
			'[tag]',
		));
		const workspace = new InMemoryWorkspace([doc]);
		const computer = new MdLinkComputer({
			...createNewMarkdownEngine(),
			async tokenize() {
				return [{ type: 'front_matter', map: [0, 4], markup: '---', content: '', children: null }];
			},
		}, workspace);

		assertLinksEqual(await computer.getAllLinks(doc, noopToken), [
			{ range: lsp.Range.create(4, 1, 4, 4), sourceText: 'tag' },
		]);
	});

	test('Should not consider links in code fenced with backticks', async () => {
		const links = await getLinksForText(joinLines(
			'```',
			'[b](https://example.com)',
			'```'));
		assertLinksEqual(links, []);
	});

	test('Should not consider links in code fenced with tilde', async () => {
		const links = await getLinksForText(joinLines(
			'~~~',
			'[b](https://example.com)',
			'~~~'));
		assertLinksEqual(links, []);
	});

	test('Should not consider links in indented code', async () => {
		const links = await getLinksForText('    [b](https://example.com)');
		assertLinksEqual(links, []);
	});

	test('Should not consider links in inline code span', async () => {
		const links = await getLinksForText('`[b](https://example.com)`');
		assertLinksEqual(links, []);
	});

	test('Should not consider links with code span inside', async () => {
		const links = await getLinksForText('[li`nk](https://example.com`)');
		assertLinksEqual(links, []);
	});

	test('Should not consider links in multiline inline code span', async () => {
		const links = await getLinksForText(joinLines(
			'`` ',
			'[b](https://example.com)',
			'``'));
		assertLinksEqual(links, []);
	});

	test('Should not consider link references in code fenced with backticks (#146714)', async () => {
		const links = await getLinksForText(joinLines(
			'```',
			'[a] [bb]',
			'```'));
		assertLinksEqual(links, []);
	});

	test('Should not consider reference sources in code fenced with backticks (#146714)', async () => {
		const links = await getLinksForText(joinLines(
			'```',
			'[a]: http://example.com;',
			'[b]: <http://example.com>;',
			'[c]: (http://example.com);',
			'```'));
		assertLinksEqual(links, []);
	});

	test('Should not consider links in multiline inline code span between between text', async () => {
		const links = await getLinksForText(joinLines(
			'[b](https://1.com) `[b](https://2.com)',
			'[b](https://3.com) ` [b](https://4.com)'));

		assertLinksEqual(links, [
			lsp.Range.create(0, 4, 0, 17),
			lsp.Range.create(1, 25, 1, 38),
		]);
	});

	test('Should not consider links in multiline inline code span with new line after the first backtick', async () => {
		const links = await getLinksForText(joinLines(
			'`',
			'[b](https://example.com)`'));
		assertLinksEqual(links, []);
	});

	test('Should not miss links in invalid multiline inline code span', async () => {
		const links = await getLinksForText(joinLines(
			'`` ',
			'',
			'[b](https://example.com)',
			'',
			'``'));
		assertLinksEqual(links, [
			lsp.Range.create(2, 4, 2, 23)
		]);
	});

	test('Should find autolinks', async () => {
		const links = await getLinksForText('pre <http://example.com> post');
		assertLinksEqual(links, [
			lsp.Range.create(0, 5, 0, 23)
		]);
	});

	test('Should keep brackets inside an autolink out of the surrounding label', async () => {
		const links = await getLinksForText(joinLines(
			'[before <https://example.org/?q=](wrong)>',
			'[before <https://example.org/?q=][id]>',
			'[see <web:[inner](wrong)> here](right.md)',
			'[outer [inner](inside.md)](<web:visible>)',
			'',
			'[id]: target.md',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), [
			'right.md', 'inside.md', 'target.md', 'https://example.org/?q=](wrong)', 'https://example.org/?q=][id]', 'web:[inner](wrong)', 'web:visible',
		]);
	});

	test('Should distinguish URI schemes from drive letters and relative filenames', async () => {
		for (const scheme of ['x', 'git+ssh', 'web.v1', 'WEB-2']) {
			const url = `${scheme}://example.org/doc.md`;
			for (const text of [`[x](${url})`, `[x]: ${url}`, `<a href="${url}">x</a>`]) {
				const [link] = await getLinksForText(text);
				assert.ok(link.href.kind === HrefKind.External);
				assert.strictEqual(link.href.uri.toString(), URI.parse(url).toString());
			}
		}
		const links = await getLinksForText(String.raw`[a](C:/a) [b](d:\b) [c](./git+ssh:notes) [d](-1:notes) [e](x:hello)`);
		assert.deepStrictEqual(links.map(link => link.href.kind), [
			HrefKind.Internal, HrefKind.Internal, HrefKind.Internal, HrefKind.Internal, HrefKind.External,
		]);
	});

	test('Should apply CommonMark scheme limits only to autolinks', async () => {
		const schemes = ['a', 'ab', 'A+1.2-z', 'a'.repeat(32), 'a'.repeat(33), '1a', 'x_y', '-aa'];
		const links = await getLinksForText(schemes.map(scheme => `<${scheme}:doc>`).join(' '));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['ab:doc', 'A+1.2-z:doc', `${'a'.repeat(32)}:doc`]);
	});

	test('Should exclude only destinations and titles from autolink detection', async () => {
		const links = await getLinksForText(joinLines(
			'[![pic](<web:image>)](<web:outer> "see `code`',
			'<web:hidden>")<web:adjacent>',
			'[<web:label>](doc.md) [ref]: <web:standalone>',
			'',
			'[ref]: <web:target>',
			'  "Title <web:title>"',
			'[invalid]: local.md <web:visible>',
		));
		assert.deepStrictEqual(links.filter(link => link.kind === MdLinkKind.AutoLink).map(link => link.source.hrefText),
			['web:adjacent', 'web:label', 'web:standalone', 'web:visible']);
	});

	test('Should keep only the rendered links in loose definition destinations', async () => {
		const links = await getLinksForText(joinLines(
			'Text', '[foo]:[live]', '[bar]:', '  [go](target.md)', '[baz]: <web:visible>',
			'', '[live]: <web:target> "Not [another](link.md)"',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['target.md', 'live', 'web:target', 'web:visible']);
	});

	test('Should ignore loose definitions inside a multiline label but keep adjacent ones', async () => {
		const links = await getLinksForText(joinLines(
			'[first', '[inside]: text', 'last](doc.md)',
			'[outside]: other.md',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['doc.md', 'other.md']);
	});

	test('Should respect blockquote depth when matching multiline definitions', async () => {
		const links = await getLinksForText([
			'> > [ref]:', '>> <doc.md>', ' > > "Title <web:one>', '>>more"',
			'> [other]: /url', '>>"not a title <web:two>"',
		].join('\r\n'));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['doc.md', '/url', 'web:two']);
		assertRangeEqual(links[0].source.titleRange!, lsp.Range.create(2, 5, 3, 7));
	});

	test('Should not detect links inside html comment blocks', async () => {
		const links = await getLinksForText(joinLines(
			`<!-- <http://example.com> -->`,
			`<!-- [text](./foo.md) -->`,
			`<!-- [text]: ./foo.md -->`,
			``,
			`<!--`,
			`<http://example.com>`,
			`-->`,
			``,
			`<!--`,
			`[text](./foo.md)`,
			`-->`,
			``,
			`<!--`,
			`[text]: ./foo.md`,
			`-->`,
		));
		assertLinksEqual(links, []);
	});

	test('Should not detect links inside inline html comments', async () => {
		// See #149678
		const links = await getLinksForText(joinLines(
			`text <!-- <http://example.com> --> text`,
			`text <!-- [text](./foo.md) --> text`,
			`text <!-- [text]: ./foo.md --> text`,
			``,
			`text <!--`,
			`<http://example.com>`,
			`--> text`,
			``,
			`text <!--`,
			`[text](./foo.md)`,
			`--> text`,
			``,
			`text <!--`,
			`[text]: ./foo.md`,
			`--> text`,
		));
		assertLinksEqual(links, []);
	});

	test('Should ignore only commented syntax, including inside link labels (#52)', async () => {
		const links = await getLinksForText(joinLines(
			'text <!-- ![](./foo.js) --><https://example.com><!--c-->[ref]',
			'[visible <!-- ![hidden](./foo.js) -->](./outer.md)',
			'text <!-- [oops -->](./foo.md)',
			'> text <!--',
			'> [hidden](bad.md)',
			'> --> [ok](end.md)',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['./outer.md', 'end.md', 'ref', 'https://example.com']);
	});

	test('Should not start comments in code, escapes, titles or a previous paragraph', async () => {
		const links = await getLinksForText(joinLines(
			'`<!--` [one](1.md) <!-- [hidden](bad.md) -->',
			String.raw`\<!-- [two](2.md) --> <!-- [hidden](bad.md) -->`,
			'[three](3.md "<!--") [four](4.md) <!-- [hidden](bad.md) -->',
			'text <!-- not closed',
			'',
			'[five](5.md) <!-- [hidden](bad.md) -->',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['1.md', '2.md', '3.md', '4.md', '5.md']);
	});

	test('Should give the first inline construct precedence over delimiters in its contents', async () => {
		const links = await getLinksForText(joinLines(
			'text <!-- ` --> [live](live.md) `code`',
			'[title](one.md "<!-- [hidden](bad.md) -->") <!-- [hidden](bad.md) -->',
			'`<!-- [hidden](bad.md) -->` <!-- [hidden](bad.md) -->[next](next.md)',
			'<span title="<!--"> [ok](ok.md) <!-- [hidden](bad.md) -->',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['live.md', 'one.md', 'next.md', 'ok.md']);
	});

	test('Should distinguish HTML attribute text and escaped backticks from real comments', async () => {
		const links = await getLinksForText(joinLines(
			'x <i title="<!--"> [live][id] <!--',
			'-->',
			'Use \\`x <!-- c1 --> y\\` and <!-- [hidden](bad.md) -->',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['id']);
	});

	test('Should only treat a backslash before an HTML tag as an escape in Markdown', async () => {
		const links = await getLinksForText(joinLines(
			String.raw`text \<img src="[x](one.md)">`,
			'',
			'<div>',
			String.raw`\<img src="two.png">`,
			'</div>',
		));
		assert.deepStrictEqual(links.map(link => link.source.hrefText), ['one.md', 'two.png']);
	});

	test('Should not mark checkboxes as links', async () => {
		const links = await getLinksForText(joinLines(
			'- [x]',
			'- [X]',
			'- [ ]',
			'* [x]',
			'* [X]',
			'* [ ]',
			``,
			`[x]: http://example.com`
		));
		assertLinksEqual(links, [
			lsp.Range.create(7, 5, 7, 23)
		]);
	});

	test('Should still find links on line with checkbox', async () => {
		const links = await getLinksForText(joinLines(
			'- [x] [x]',
			'- [X] [x]',
			'- [] [x]',
			``,
			`[x]: http://example.com`
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 7, 0, 8),
			lsp.Range.create(1, 7, 1, 8),
			lsp.Range.create(2, 6, 2, 7),
			lsp.Range.create(4, 5, 4, 23),
		]);
	});

	test('Should find link only within angle brackets', async () => {
		const links = await getLinksForText(joinLines(
			`[link](<path>)`
		));
		assertLinksEqual(links, [lsp.Range.create(0, 8, 0, 12)]);
	});

	test('Should find link within angle brackets even with link title', async () => {
		const links = await getLinksForText(joinLines(
			`[link](<path> "test title")`
		));
		assertLinksEqual(links, [lsp.Range.create(0, 8, 0, 12)]);
	});

	test('Should find link within angle brackets even with surrounding spaces', async () => {
		const links = await getLinksForText(joinLines(
			`[link]( <path> )`
		));
		assertLinksEqual(links, [lsp.Range.create(0, 9, 0, 13)]);
	});

	test('Should find link within angle brackets for image hyperlinks', async () => {
		const links = await getLinksForText(joinLines(
			`![link](<path>)`
		));
		assertLinksEqual(links, [lsp.Range.create(0, 9, 0, 13)]);
	});

	test('Should find link with spaces in angle brackets for image hyperlinks with titles', async () => {
		const links = await getLinksForText(joinLines(
			`![link](< path > "test")`
		));
		assertLinksEqual(links, [lsp.Range.create(0, 9, 0, 15)]);
	});


	test('Should not find link due to incorrect angle bracket notation or usage', async () => {
		const links = await getLinksForText(joinLines(
			`[link](<path )`,
			`[link](<> path>)`,
			`[link](> path)`,
		));
		assertLinksEqual(links, []);
	});

	test('Should find link within angle brackets even with space inside link', async () => {
		const links = await getLinksForText(joinLines(
			`[link](<pa th>)`
		));

		assertLinksEqual(links, [lsp.Range.create(0, 8, 0, 13)]);
	});

	test('Should find link within angle brackets with spaces in fragment', async () => {
		const links = await getLinksForText(joinLines(
			`[link](<pa th#fr agment>)`
		));

		assertLinksEqual(links, [lsp.Range.create(0, 8, 0, 23)]);
	});

	test('Should find links with titles', async () => {
		const links = await getLinksForText(joinLines(
			`[link](<no such.md> "text")`,
			`[link](<no such.md> 'text')`,
			`[link](<no such.md> (text))`,
			`[link](no-such.md "text")`,
			`[link](no-such.md 'text')`,
			`[link](no-such.md (text))`,
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 8, 0, 18),
			lsp.Range.create(1, 8, 1, 18),
			lsp.Range.create(2, 8, 2, 18),
			lsp.Range.create(3, 7, 3, 17),
			lsp.Range.create(4, 7, 4, 17),
			lsp.Range.create(5, 7, 5, 17),
		]);
	});

	test('Should not include link with empty angle bracket', async () => {
		const links = await getLinksForText(joinLines(
			`[](<>)`,
			`[link](<>)`,
			`[link](<> "text")`,
			`[link](<> 'text')`,
			`[link](<> (text))`,
		));
		assertLinksEqual(links, []);
	});

	test('Should return uri of inner document', async () => {
		const subScheme = 'sub-doc';
		const parentUri = workspacePath('test.md');
		const docUri = parentUri.with({
			scheme: subScheme,
			fragment: 'abc',
		});

		const doc = new InMemoryDocument(docUri, joinLines(
			`# Header`,
			`[abc](#header)`,
		));

		const workspace = new class extends InMemoryWorkspace {
			constructor() {
				super([doc]);
			}

			getContainingDocument(resource: URI): ContainingDocumentContext | undefined {
				if (resource.scheme === 'sub-doc') {
					return {
						uri: resource.with({ scheme: parentUri.scheme }),
						children: [],
					};
				}
				return undefined;
			}
		};

		const links = await getLinks(doc, workspace);
		assert.strictEqual(links.length, 1);

		const link = links[0];
		assert.strictEqual((link.href as InternalHref).path.toString(), docUri.toString());
	});

	test(`Should allow links to end with ':' if they are not link defs (https://github.com/microsoft/vscode/issues/162691)`, async () => {
		const links = await getLinksForText(joinLines(
			`- [@just-web/contributions]: dependency of other packages`,
			`- [@just-web/contributions]:`,
			`- [@just-web/contributions][]:`,
			`- [@just-web/contributions][ref]:`,
			`- [@just-web/contributions]: abc`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 3, 0, 26),
			lsp.Range.create(1, 3, 1, 26),
			lsp.Range.create(2, 3, 2, 26),
			lsp.Range.create(3, 28, 3, 31),
			{ range: lsp.Range.create(4, 29, 4, 32), sourceText: 'abc' },
		]);
	});

	test(`Should handle reference links with backticks`, async () => {
		const links = await getLinksForText(joinLines(
			'[`github`][github]',
			``,
			`[github]: https://github.com`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 11, 0, 17),
			lsp.Range.create(2, 10, 2, 28),
		]);
	});

	test('Should find reference links to images', async () => {
		const links = await getLinksForText(joinLines(
			`[![alt](img)][def]`,
			``,
			`[def]: http://example.com`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 8, 0, 11),
			lsp.Range.create(0, 14, 0, 17),
			lsp.Range.create(2, 7, 2, 25),
		]);
	});

	test('Should find links to images references', async () => {
		const links = await getLinksForText(joinLines(
			`[![alt][def]](img)`,
			``,
			`[def]: http://example.com`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 14, 0, 17),
			lsp.Range.create(0, 8, 0, 11),
			lsp.Range.create(2, 7, 2, 25),
		]);
	});

	test('Should find reference links to image references', async () => {
		const links = await getLinksForText(joinLines(
			`[![alt][img]][def]`,
			``,
			`[def]: http://example.com`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 8, 0, 11),
			lsp.Range.create(0, 14, 0, 17),
			lsp.Range.create(2, 7, 2, 25),
		]);
	});

	test('Should find reference link with nested brackets', async () => {
		const links = await getLinksForText(joinLines(
			`[[test]]`,
			``,
			`[test]: http://example.com`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 2, 0, 6),
			lsp.Range.create(2, 8, 2, 26),
		]);
	});

	test('Should find reference link with escaped brackets', async () => {
		const links = await getLinksForText(joinLines(
			String.raw`[some text][\[test\]]`,
			String.raw`[\[test\]][]`,
			String.raw`[\[test\]]`,
			String.raw``,
			String.raw`[\[test\]]: http://example.com`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 12, 0, 20),
			lsp.Range.create(1, 1, 1, 9),
			lsp.Range.create(2, 1, 2, 9),
			lsp.Range.create(4, 12, 4, 30),
		]);
	});

	test('Should use only the parsed quoted HTML attribute and its source range', async () => {
		for (const text of [
			`<img data-src="other.png" src="cat&amp;dog.png">`,
			`<img alt='src="other.png"'src="cat&amp;dog.png">`,
			`<img alt=""\r\n  src = 'cat&amp;dog.png' src="other.png">`,
			`<a data-href='other.md' href = "cat&amp;dog.png">href="other.md"</a>`,
		]) {
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			const links = await getLinks(doc, new InMemoryWorkspace([doc]));
			assert.strictEqual(links.length, 1);
			assert.strictEqual(links[0].source.hrefText, 'cat&dog.png');
			assert.strictEqual(doc.getText(links[0].source.hrefRange), 'cat&amp;dog.png');
		}
		assertLinksEqual(await getLinksForText('<img src="" src="cat.png">'), []);
		assertLinksEqual(await getLinksForText('<img src=cat.png src="cat.png">'), []);
	});

	test('Should find src in block html <img>', async () => {
		const links = await getLinksForText(joinLines(
			`<img src="cat.png">`,
			``,
			`<img src='cat.png'>`,
			``,
			`<img src='cat.png' />`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 10, 0, 17),
			lsp.Range.create(2, 10, 2, 17),
			lsp.Range.create(4, 10, 4, 17),
		]);
	});

	test('Should find src in inline html <img>', async () => {
		const links = await getLinksForText(joinLines(
			`text <img src="cat.png"> more text`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 15, 0, 22),
		]);
	});

	test('Should ignore html link in code block', async () => {
		const links = await getLinksForText(joinLines(
			`inline \`<img src="cat.png">\``,
			``,
			`~~~`,
			`<img src="cat.png">`,
			`~~~`
		));

		assertLinksEqual(links, []);
	});

	test('Should find angle bracket links with escapes', async () => {
		const links = await getLinksForText(joinLines(
			String.raw`![text](<\<cat\>.gif>)`,
			String.raw``,
			String.raw`[def]: <\<cat\>.gif>`
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 9, 0, 20),
			lsp.Range.create(2, 8, 2, 19),
		]);
	});

	test('Should not find reference links in inline code (#153)', async () => {
		const links = await getLinksForText(joinLines(
			'- `[!xyz].js` `ab.js` `[^xyz].js` `[!x-z].js`。',
		));

		assertLinksEqual(links, []);
	});

	test('Should not catastrophical backtrack on slashes', async () => {
		const links = await getLinksForText(joinLines(
			`# symbol`,
			String.raw`[\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\`,
		));

		assertLinksEqual(links, []);
	});

	test('Should not crash on definition that spans multiple lines (#192)', async () => {
		const links = await getLinksForText(joinLines(
			`Options`,
			`[positional parameters]:`,
			`-R: recursively list subdirectories.`,
		));

		assertLinksEqual(links, []);
	});

	test('Should find multi-line links', async () => {
		const links = await getLinksForText(joinLines(
			`[te`,
			`xt](foo.md)`,
			`[te`,
			`xt](foo.md#abc 'text')`,
			`[te`,
			`xt](<foo.md#abc>)`,
			``,
			`[`,
			`text`,
			`](`,
			`foo.md`,
			`)`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(1, 4, 1, 10),
			lsp.Range.create(3, 4, 3, 14),
			lsp.Range.create(5, 5, 5, 15),
			lsp.Range.create(10, 0, 10, 6),
		]);
	});

	test('Should support angle bracket fragment links', async () => {
		const links = await getLinksForText(joinLines(
			`# A b c`,
			`[text](<#a b c>):`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(1, 8, 1, 14),
		]);
	});

	for (const path of ['', 'doc.md', 'some doc.md']) {
		test(`Should locate angle bracket definition fragments after path ${JSON.stringify(path)}`, async () => {
			const links = await getLinksForText(`[ref]: <${path}#heading>`);
			assert.strictEqual(links.length, 1);
			assert.strictEqual(links[0].source.hrefPathText, path);
			assert.ok(links[0].source.hrefFragmentRange);
			assertRangeEqual(links[0].source.hrefFragmentRange, lsp.Range.create(0, 9 + path.length, 0, 16 + path.length));
		});
	}
});


suite('Link provider', () => {

	const testFile = workspacePath('x.md');

	function createLinkProvider(workspace: InMemoryWorkspace) {
		const engine = createNewMarkdownEngine();
		const tocProvider = new MdTableOfContentsProvider(engine, workspace, nulLogger);
		return new MdLinkProvider(getLsConfiguration({}), engine, workspace, tocProvider, nulLogger);
	}

	function getLinksForFile(fileContents: string) {
		const doc = new InMemoryDocument(testFile, fileContents);
		const provider = createLinkProvider(new InMemoryWorkspace([doc]));
		return provider.provideDocumentLinks(doc, noopToken);
	}

	function assertLinksEqual(actualLinks: readonly lsp.DocumentLink[], expectedRanges: readonly lsp.Range[]) {
		assert.strictEqual(actualLinks.length, expectedRanges.length);

		for (let i = 0; i < actualLinks.length; ++i) {
			assertRangeEqual(actualLinks[i].range, expectedRanges[i], `Range ${i} to be equal`);
		}
	}

	async function getTargetUri(provider: MdLinkProvider, link: lsp.DocumentLink): Promise<URI> {
		const resolved = link.target ? link : await provider.resolveDocumentLink(link, noopToken);
		assert.ok(resolved?.target);
		return URI.parse(resolved.target);
	}

	async function assertFileLinkTarget(doc: InMemoryDocument, workspace: InMemoryWorkspace, expected: URI) {
		const provider = createLinkProvider(workspace);
		const [link] = await provider.provideDocumentLinks(doc, noopToken);
		const href = doc.getText(link.range);
		const resolved = await getTargetUri(provider, link);
		assert.strictEqual(resolved.toString(), expected.toString(), href);

		const target = await provider.resolveLinkTarget(href, doc.$uri, noopToken);
		assert.strictEqual(target?.kind, 'file', href);
		assert.strictEqual(target.uri.toString(), expected.toString(), href);
	}

	test('Should preserve unconsumed file fragments through both resolution APIs', async () => {
		const pdf = workspacePath('file.pdf');
		for (const [href, fragment] of [
			['file.pdf#page=3', 'page=3'],
			['file.pdf#page%3D3', 'page=3'],
			['file.pdf#nameddest=Chapter%201', 'nameddest=Chapter 1'],
			['file.pdf#nameddest=Chapter%25201', 'nameddest=Chapter%201'],
			['file.pdf#zoom=100%', 'zoom=100%'],
			['file.pdf', ''],
			['file.pdf#', ''],
		]) {
			const doc = new InMemoryDocument(testFile, `[pdf](${href})`);
			await assertFileLinkTarget(doc, new InMemoryWorkspace([doc, pdf]), pdf.with({ fragment }));
		}
	});

	test('Should preserve the fragment on a missing file', async () => {
		const doc = new InMemoryDocument(testFile, '[pdf](missing.pdf#page=3)');
		await assertFileLinkTarget(doc, new InMemoryWorkspace([doc]), workspacePath('missing.pdf').with({ fragment: 'page=3' }));
	});

	test('Should not replace the fragment identifying an embedded document', async () => {
		const uri = testFile.with({ scheme: 'sub-doc', fragment: 'abc' });
		const doc = new InMemoryDocument(uri, '[link](#unknown)');
		const workspace = new class extends InMemoryWorkspace {
			getContainingDocument(): ContainingDocumentContext {
				return { uri: testFile, children: [{ uri }] };
			}
		}([doc]);
		await assertFileLinkTarget(doc, workspace, uri);
	});

	test('Should not replace the fragment identifying a missing document', async () => {
		const uri = testFile.with({ scheme: 'sub-doc', fragment: 'abc' });
		const doc = new InMemoryDocument(uri, '[link](#unknown)');
		await assertFileLinkTarget(doc, new InMemoryWorkspace([]), uri);
	});

	test('Should not link heading text to a definition inside prose', async () => {
		const links = await getLinksForFile(joinLines(
			'# See [Guide] and [Real]', '', 'See [Guide]', '[Guide]: guide.md', '', '[Real]: real.md',
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 19, 0, 23),
			lsp.Range.create(2, 5, 2, 10),
			lsp.Range.create(3, 9, 3, 17),
			lsp.Range.create(5, 8, 5, 15),
		]);
	});

	test('Should preserve parsed HTML fragments and reference definition targets', async () => {
		const doc = new InMemoryDocument(testFile, joinLines(
			'<a href="file.pdf&#35;page=3">pdf</a>',
			'<a href="file.pdf#nameddest=A&amp;B">pdf</a>',
			'[pdf](<file.pdf#page=3>)',
			'[pdf][ref]',
			'[ref]: file.pdf#page=3',
		));
		const provider = createLinkProvider(new InMemoryWorkspace([doc, workspacePath('file.pdf')]));
		const links = await provider.provideDocumentLinks(doc, noopToken);
		assert.strictEqual(links.length, 5);
		const fragments: string[] = [];
		for (const link of links) {
			fragments[link.range.start.line] = (await getTargetUri(provider, link)).fragment;
		}
		assert.deepStrictEqual(fragments, ['page=3', 'nameddest=A&B', 'page=3', 'L5,8', 'page=3']);
	});

	test('Should resolve the computed fragment after source text changes', async () => {
		const doc = new InMemoryDocument(testFile, '[pdf](file.pdf#page=3)');
		const workspace = new InMemoryWorkspace([doc, workspacePath('file.pdf')]);
		const provider = createLinkProvider(workspace);
		const [link] = await provider.provideDocumentLinks(doc, noopToken);
		doc.replaceContents('[pdf](file.pdf#page=4)');
		workspace.updateDocument(doc);
		assert.strictEqual((await getTargetUri(provider, link)).fragment, 'page=3');
	});

	test('Should retain resolved line ranges, headings and folder commands', async () => {
		const target = new InMemoryDocument(workspacePath('target.md'), '# Heading');
		const doc = new InMemoryDocument(testFile, joinLines(
			'[line](file.pdf#L10)',
			'[range](file.pdf#L10%2C2-L12%2C4)',
			'[heading](target.md#heading)',
			'[unknown](target#unknown)',
			'[folder](folder#page=3)',
		));
		const pdf = workspacePath('file.pdf');
		const provider = createLinkProvider(new InMemoryWorkspace([doc, target, pdf, workspacePath('folder/child.md')]));
		const links = await provider.provideDocumentLinks(doc, noopToken);
		const [line, range, heading, unknown, folder] = await Promise.all(links.map(link => getTargetUri(provider, link)));
		assert.strictEqual(line.toString(), pdf.with({ fragment: 'L10,1' }).toString());
		assert.strictEqual(range.toString(), pdf.with({ fragment: 'L10,2-L12,4' }).toString());
		assert.strictEqual(heading.toString(), target.$uri.with({ fragment: 'L1,1' }).toString());
		assert.strictEqual(unknown.toString(), target.$uri.with({ fragment: 'unknown' }).toString());
		assert.strictEqual(folder.scheme, 'command');
		assert.strictEqual(folder.path, 'revealInExplorer');
		assert.strictEqual(URI.revive(JSON.parse(folder.query)[0]).toString(), workspacePath('folder').toString());
	});

	test('Should emit nonempty links in source order and keep empty definitions navigable', async () => {
		const links = await getLinksForFile(joinLines('<git+ssh:repo> [ref] [x](x.md)', '', '[ref]: <>'));
		assertLinksEqual(links, [
			lsp.Range.create(0, 1, 0, 13),
			lsp.Range.create(0, 16, 0, 19),
			lsp.Range.create(0, 25, 0, 29),
		]);
		assert.strictEqual(links[1].target, testFile.with({ fragment: 'L3,9' }).toString(true));
	});

	test('Should include defined reference links (#141285)', async () => {
		const links = await getLinksForFile(joinLines(
			'[ref]',
			'[ref][]',
			'[ref][ref]',
			'',
			'[ref]: http://example.com'
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 1, 0, 4),
			lsp.Range.create(1, 1, 1, 4),
			lsp.Range.create(2, 6, 2, 9),
			lsp.Range.create(4, 7, 4, 25),
		]);
	});

	test('Should not include reference link shorthand when definition does not exist (#141285)', async () => {
		const links = await getLinksForFile('[ref]');
		assertLinksEqual(links, []);
	});

	test('Should find reference links case insensitively', async () => {
		const links = await getLinksForFile(joinLines(
			'[ref]',
			'[rEf][]',
			'[ref][ReF]',
			'',
			'[REF]: http://example.com'
		));
		assertLinksEqual(links, [
			lsp.Range.create(0, 1, 0, 4),
			lsp.Range.create(1, 1, 1, 4),
			lsp.Range.create(2, 6, 2, 9),
			lsp.Range.create(4, 7, 4, 25),
		]);
	});

	test('Should use first link reference found in document', async () => {
		const links = await getLinksForFile(joinLines(
			`[abc]`,
			``,
			`[abc]: http://example.com/1`,
			`[abc]: http://example.com/2`,
		));

		assertLinksEqual(links, [
			lsp.Range.create(0, 1, 0, 4),
			lsp.Range.create(2, 7, 2, 27),
			lsp.Range.create(3, 7, 3, 27),
		]);

		assert.strictEqual(links[0].target, testFile.with({ fragment: 'L3,8' }).toString(true));
	});

	test('Should not encode link', async () => {
		const exampleUrl = 'http://example/%A5%C8';
		const links = await getLinksForFile(joinLines(
			`[link](${exampleUrl})`
		));
		assert.strictEqual(links[0].target, exampleUrl);
	});

	test('Should preserve encoded external link targets', async () => {
		const encodedPathUrl = 'https://firebasestorage.googleapis.com/v0/b/brewlangerie.appspot.com/o/products%2FzVNZkudXJyq8bPGTXUxx%2FBetterave-Sesame.jpg?alt=media&token=0b2310c4-3ea6-4207-bbde-9c3710ba0437';
		const textFragmentUrl = 'https://ffmpeg.org/ffmpeg-all.html?test=a%23b%20c#:~:text=%2Dversion';
		const links = await getLinksForFile(joinLines(
			`[encoded-path](${encodedPathUrl})`,
			`[text-fragment](${textFragmentUrl})`,
		));

		assert.strictEqual(links[0].target, encodedPathUrl);
		assert.strictEqual(links[1].target, textFragmentUrl);
	});

	test('Should resolve href fragment links in angle brackets', async () => {
		const doc = new InMemoryDocument(testFile, joinLines(
			`# a b c`,
			`[link](<#a b c>)`,
			`[link](<#a-b-c>)`
		));
		const provider = createLinkProvider(new InMemoryWorkspace([doc]));
		const links = await provider.provideDocumentLinks(doc, noopToken);
		assert.strictEqual(links.length, 2);

		const expectedFragmentTarget = doc.$uri.with({ fragment: 'L1,1' }).toString(true);

		{
			const resolved = await provider.resolveDocumentLink(links[0], noopToken);
			assert.strictEqual(resolved?.target, expectedFragmentTarget);
		}

		{
			const resolved1 = await provider.resolveDocumentLink(links[1], noopToken);
			assert.strictEqual(resolved1?.target, expectedFragmentTarget);
		}
	});

	test('Should resolve href fragment links in angle brackets in other files', async () => {
		const targetDoc = new InMemoryDocument(workspacePath('space file'), joinLines(
			`# a b c`,
		));

		const activeDoc = new InMemoryDocument(workspacePath('other'), joinLines(
			`[link](<space file#a b c>)`,
			`[link](<space file#a-b-c>)`
		));
		const provider = createLinkProvider(new InMemoryWorkspace([targetDoc, activeDoc]));
		const links = await provider.provideDocumentLinks(activeDoc, noopToken);
		assert.strictEqual(links.length, 2);

		const expectedFragmentTarget = targetDoc.$uri.with({ fragment: 'L1,1' }).toString(true);

		{
			const resolved = await provider.resolveDocumentLink(links[0], noopToken);
			assert.strictEqual(resolved?.target, expectedFragmentTarget);
		}

		{
			const resolved1 = await provider.resolveDocumentLink(links[1], noopToken);
			assert.strictEqual(resolved1?.target, expectedFragmentTarget);
		}
	});

	test('Should resolve an angle-bracket fragment to a literal HTML id before a similar heading', async () => {
		const doc = new InMemoryDocument(testFile, joinLines('# FooBar', '', '<div id="foo.bar"></div>', '', '[link](<#foo.bar>)'));
		const provider = createLinkProvider(new InMemoryWorkspace([doc]));
		const [link] = await provider.provideDocumentLinks(doc, noopToken);
		const resolved = await provider.resolveDocumentLink(link, noopToken);
		assert.strictEqual(resolved?.target, doc.$uri.with({ fragment: 'L3,10' }).toString(true));
	});

	test('Should resolve link to HTML id anchor in same file', async () => {
		const doc = new InMemoryDocument(testFile, joinLines(
			`<div id="my-target"></div>`,
			``,
			`[link](#my-target)`,
		));
		const provider = createLinkProvider(new InMemoryWorkspace([doc]));
		const links = await provider.provideDocumentLinks(doc, noopToken);
		assert.strictEqual(links.length, 1);

		const resolved = await provider.resolveDocumentLink(links[0], noopToken);
		const expectedTarget = doc.$uri.with({ fragment: 'L1,10' }).toString(true);
		assert.strictEqual(resolved?.target, expectedTarget);
	});

	test('Should resolve link to HTML id anchor in other file', async () => {
		const targetDoc = new InMemoryDocument(workspacePath('other.md'), joinLines(
			`<span id="my-target">content</span>`,
		));
		const activeDoc = new InMemoryDocument(testFile, joinLines(
			`[link](other.md#my-target)`,
		));
		const provider = createLinkProvider(new InMemoryWorkspace([targetDoc, activeDoc]));
		const links = await provider.provideDocumentLinks(activeDoc, noopToken);
		assert.strictEqual(links.length, 1);

		const resolved = await provider.resolveDocumentLink(links[0], noopToken);
		const expectedTarget = targetDoc.$uri.with({ fragment: 'L1,11' }).toString(true);
		assert.strictEqual(resolved?.target, expectedTarget);
	});

	test('Should resolve link to header over HTML id when both match', async () => {
		const doc = new InMemoryDocument(testFile, joinLines(
			`# My Header`,
			``,
			`<div id="my-header"></div>`,
			``,
			`[link](#my-header)`,
		));
		const provider = createLinkProvider(new InMemoryWorkspace([doc]));
		const links = await provider.provideDocumentLinks(doc, noopToken);
		assert.strictEqual(links.length, 1);

		const resolved = await provider.resolveDocumentLink(links[0], noopToken);
		// Should resolve to the header (line 1), not the HTML id (line 3)
		const expectedTarget = doc.$uri.with({ fragment: 'L1,1' }).toString(true);
		assert.strictEqual(resolved?.target, expectedTarget);
	});
});
