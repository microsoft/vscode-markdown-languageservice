/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../../config.js';
import { createLanguageService } from '../../index.js';
import { MdExtractLinkDefinitionCodeActionProvider } from '../../languageFeatures/codeActions/extractLinkDef.js';
import { MdLinkProvider } from '../../languageFeatures/documentLinks.js';
import { MdTableOfContentsProvider } from '../../tableOfContents.js';
import { InMemoryDocument } from '../../types/inMemoryDocument.js';
import { noopToken } from '../../util/cancellation.js';
import { createNewMarkdownEngine } from '../engine.js';
import { InMemoryWorkspace } from '../inMemoryWorkspace.js';
import { nulLogger } from '../nulLogging.js';
import { applyActionEdit, DisposableStore, joinLines, withStore, workspacePath } from '../util.js';

async function getActions(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position, end = pos): Promise<lsp.CodeAction[]> {
	const workspace = store.add(new InMemoryWorkspace([doc]));
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration({});

	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
	const provider = new MdExtractLinkDefinitionCodeActionProvider(linkProvider);
	return provider.getActions(doc, lsp.Range.create(pos, end), lsp.CodeActionContext.create([], undefined, undefined), noopToken);
}

function assertActiveActionCount(actions: readonly lsp.CodeAction[], expectedCount: number) {
	assert.strictEqual(actions.filter(action => !action.disabled).length, expectedCount);
}

suite('Extract link definition code action', () => {
	test('Should return disabled code action when not on link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`test`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assert.strictEqual(actions.length, 1);
		assert.strictEqual(actions[0].disabled?.reason, MdExtractLinkDefinitionCodeActionProvider.notOnLinkAction.disabled!.reason!);
	}));

	test('Should return disabled code action when already on reference link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text][ref]`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assert.strictEqual(actions.length, 1);
		assert.strictEqual(actions[0].disabled?.reason, MdExtractLinkDefinitionCodeActionProvider.alreadyRefLinkAction.disabled!.reason!);
	}));

	test('Should return action for simple internal link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](./img.png)`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assert.strictEqual(actions.length, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[text][def]`,
			``,
			`[def]: ./img.png`,
		));
	}));

	test('Should be triggerable on link text or title', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`a [text](./img.png) b`
		));

		const expectedNewContent = joinLines(
			`a [text][def] b`,
			``,
			`[def]: ./img.png`
		);

		{
			// Before link
			const actions = await getActions(store, doc, { line: 0, character: 1 });
			assert.strictEqual(actions.length, 1);
			assert.strictEqual(actions[0].disabled?.reason, MdExtractLinkDefinitionCodeActionProvider.notOnLinkAction.disabled?.reason);
		}
		{
			// On opening `[`
			const actions = await getActions(store, doc, { line: 0, character: 2 });
			assertActiveActionCount(actions, 1);
			assert.strictEqual(applyActionEdit(doc, actions[0]), expectedNewContent);
		}
		{
			// On opening link text
			const actions = await getActions(store, doc, { line: 0, character: 5 });
			assertActiveActionCount(actions, 1);
			assert.strictEqual(applyActionEdit(doc, actions[0]), expectedNewContent);
		}
		{
			// On link target
			const actions = await getActions(store, doc, { line: 0, character: 14 });
			assertActiveActionCount(actions, 1);
			assert.strictEqual(applyActionEdit(doc, actions[0]), expectedNewContent);
		}
		{
			// On closing `)`
			const actions = await getActions(store, doc, { line: 0, character: 19 });
			assertActiveActionCount(actions, 1);
			assert.strictEqual(applyActionEdit(doc, actions[0]), expectedNewContent);
		}
		{
			// After link
			const actions = await getActions(store, doc, { line: 0, character: 20 });
			assert.strictEqual(actions.length, 1);
			assert.strictEqual(actions[0].disabled?.reason, MdExtractLinkDefinitionCodeActionProvider.notOnLinkAction.disabled?.reason);
		}
	}));

	test('Should add to existing link block', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](./img.png)`,
			``,
			`[abc]: http:://example.com`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[text][def]`,
			``,
			`[abc]: http:://example.com`,
			`[def]: ./img.png`
		));
	}));

	test('Should use new placeholder if existing is already taken', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](http://example.com?3)`,
			``,
			`[def]: http:://example.com?1`,
			`[def2]: http:://example.com?2`,
			`[def4]: http:://example.com?4`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[text][def3]`,
			``,
			`[def]: http:://example.com?1`,
			`[def2]: http:://example.com?2`,
			`[def4]: http:://example.com?4`,
			`[def3]: http://example.com?3`
		));
	}));

	test('Should preserve title', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](http://example.com "some title")`,
			``,
			`[abc]: http:://example.com`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[text][def]`,
			``,
			`[abc]: http:://example.com`,
			`[def]: http://example.com "some title"`,
		));
	}));

	test('Should work for link with leading and trailing whitespace', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](    http://example.com "some title"   )`,
			``,
			`[abc]: http:://example.com`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[text][def]`,
			``,
			`[abc]: http:://example.com`,
			`[def]: http://example.com "some title"`,
		));
	}));

	test('Should work for bracketed link paths', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](<path to img.png> "title text")`,
			``,
			`[abc]: http:://example.com`
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[text][def]`,
			``,
			`[abc]: http:://example.com`,
			`[def]: <path to img.png> "title text"`,
		));
	}));

	test('Should preserve trailing newlines', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](/path/to/img.png)`,
			``,
			`[abc]: http:://example.com?abc`,
			`[xyz]: http:://example.com?xyz`,
			``,
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[text][def]`,
			``,
			`[abc]: http:://example.com?abc`,
			`[xyz]: http:://example.com?xyz`,
			`[def]: /path/to/img.png`,
			``,
		));
	}));

	test('Should replace all occurrences of link', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`a [text](/img.png) b`,
			``,
			`# c [text](/img.png)`,
			``,
			`[abc]: http:://example.com?abc`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`a [text][def] b`,
			``,
			`# c [text][def]`,
			``,
			`[abc]: http:://example.com?abc`,
			`[def]: /img.png`,
		));
	}));

	test('Should not extract occurrences where fragments differ', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`a [text](http://example.com#a)`,
			`b [text](http://example.com#b)`,
			`a [text](http://example.com#a)`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`a [text][def]`,
			`b [text](http://example.com#b)`,
			`a [text][def]`,
			``,
			`[def]: http://example.com#a`,
		));
	}));

	test('Extract should take inner link when dealing with nested links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[![asset_name](http://example.com)](link)`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 20 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`[![asset_name][def]](link)`,
			``,
			`[def]: http://example.com`,
		));
	}));

	test('Extract should be triggerable with cursor on ! for image links', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`![alt](http://example.com)`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 0 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`![alt][def]`,
			``,
			`[def]: http://example.com`,
		));
	}));

	test('Extract should replace a bracketed destination once and leave HTML attributes alone', withStore(async (store) => {
		const html = '<a href = "https://example.com">more</a>';
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			'[text](<https://example.com>)', '', html,
		));
		for (const character of [2, 12]) {
			const actions = await getActions(store, doc, { line: 0, character });
			assertActiveActionCount(actions, 1);
			assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines('[text][def]', '', html, '', '[def]: <https://example.com>'));
		}
		assertActiveActionCount(await getActions(store, doc, { line: 2, character: 15 }), 0);
	}));

	test('Extract should not fall back to the enclosing link from an HTML attribute', withStore(async (store) => {
		for (const image of ['<img src="cat.png">', `<img src='cat.png'>`, '<img src=cat.png>']) {
			const text = `[${image}](page.md)`;
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			const start = text.indexOf('cat.png');
			assertActiveActionCount(await getActions(store, doc, doc.positionAt(start + 1)), 0);
			assertActiveActionCount(await getActions(store, doc, doc.positionAt(start), doc.positionAt(start + 'cat.png'.length)), 0);

			const expected = joinLines(`[${image}][def]`, '', '[def]: page.md');
			const onTarget = await getActions(store, doc, doc.positionAt(text.indexOf('page.md')));
			const onLink = await getActions(store, doc, doc.positionAt(0), doc.positionAt(text.length));
			assert.strictEqual(applyActionEdit(doc, onTarget[0]), expected);
			assert.strictEqual(applyActionEdit(doc, onLink[0]), expected);
		}
	}));

	test('Extract should respect a block definition without workspace folders', withStore(async (store) => {
		const text = joinLines('[a][ID](one.md) [b](two.md)', '', '[id]: /target.md');
		const doc = new InMemoryDocument(workspacePath('test.md'), text);
		const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));
		const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
		const links = await service.getDocumentLinks(doc, noopToken);
		assert.deepStrictEqual(links.map(link => doc.getText(link.range)), ['two.md']);

		const pos = doc.positionAt(text.indexOf('one.md'));
		const actions = await service.getCodeActions(doc, lsp.Range.create(pos, pos), { diagnostics: [], only: [lsp.CodeActionKind.RefactorExtract] }, noopToken);
		assertActiveActionCount(actions, 0);
	}));

	test('Extract should reserve unresolved labels without workspace folders', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines('[a](one.md)', '', '[def]: /target.md'));
		const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));
		const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
		const actions = await service.getCodeActions(doc, lsp.Range.create(0, 4, 0, 4), { diagnostics: [], only: [lsp.CodeActionKind.RefactorExtract] }, noopToken);
		assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines('[a][def2]', '', '[def]: /target.md', '', '[def2]: one.md'));
	}));

	test('Extract should protect duplicate attribute values without hiding the enclosing target', withStore(async (store) => {
		const text = '[<img src="first.png" src="second.png" alt="a" alt="b">](page.md)';
		const doc = new InMemoryDocument(workspacePath('test.md'), text);
		for (const value of ['first.png', 'second.png', '"b"']) {
			assertActiveActionCount(await getActions(store, doc, doc.positionAt(text.indexOf(value) + 1)), 0);
		}
		const actions = await getActions(store, doc, doc.positionAt(text.indexOf('page.md')));
		assert.strictEqual(applyActionEdit(doc, actions[0]), text.replace('(page.md)', '[def]\n\n[def]: page.md'));
	}));

	test('Extract should preserve comments after an unresolved image invalidates a link', withStore(async (store) => {
		const text = '[live](x) [outer ![[inner](i)]](o "<i>") <!-- [fake](x) -->';
		const doc = new InMemoryDocument(workspacePath('test.md'), text);
		assertActiveActionCount(await getActions(store, doc, doc.positionAt(text.indexOf('o "'))), 0);
		const actions = await getActions(store, doc, doc.positionAt(2));
		assert.strictEqual(applyActionEdit(doc, actions[0]), text.replace('(x)', '[def]') + '\n\n[def]: x');
	}));

	test('Extract should preserve comments in table cells with escaped pipes', withStore(async (store) => {
		const text = joinLines('[live](x)', '', '| A | B |', '|---|---|',
			'| <!-- a\\|b [fake](x) --> | [real](x) |',
			'| <span title="a\\|b">text</span> | <!-- [later](x) --> |');
		const doc = new InMemoryDocument(workspacePath('test.md'), text);
		for (const value of ['fake', 'later']) {
			assertActiveActionCount(await getActions(store, doc, doc.positionAt(text.indexOf(value))), 0);
		}
		const actions = await getActions(store, doc, doc.positionAt(2));
		assert.strictEqual(applyActionEdit(doc, actions[0]), text.replaceAll(/(\[(?:live|real)\])\(x\)/g, '$1[def]') + '\n\n[def]: x');
	}));

	test('Extract should keep tab-indented list comments intact and include links after the close', withStore(async (store) => {
		for (const prefix of ['- ', '1. ']) {
			const text = `${prefix}[live](x) <!--\n\t[fake](x) --> [real](x)`;
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			const actions = await getActions(store, doc, doc.positionAt(text.indexOf('live')));
			assert.strictEqual(applyActionEdit(doc, actions[0]), `${prefix}[live][def] <!--\n\t[fake](x) --> [real][def]\n\n[def]: x`);
		}
	}));

	test('Extract should preserve code and comments in a possible reference label', withStore(async (store) => {
		for (const [text, definition = ''] of [
			['[foo][`foo] [fake](x)`]'],
			['[][`foo] [fake](x)`]'],
			['[foo][`foo] [fake](x)`]', '[`foo]: y'],
			['[foo][<!--] [fake](x) -->]'],
			['[foo][<!-- a -->] <!-- [fake](x) -->'],
		]) {
			const doc = new InMemoryDocument(workspacePath('test.md'), `[a](x) ${text}` + (definition ? `\n\n${definition}` : ''));
			const actions = await getActions(store, doc, lsp.Position.create(0, 4));
			const expected = joinLines(`[a][def] ${text}`, '', ...(definition ? [definition] : []), '[def]: x');
			assert.strictEqual(applyActionEdit(doc, actions[0]), expected);
			assertActiveActionCount(await getActions(store, doc, doc.positionAt(doc.getText().indexOf('fake'))), 0);
		}
	}));

	test('Extract should only combine identical destinations and titles', withStore(async (store) => {
		for (const [target, other] of [
			['https://example.org/a/b', '<https://example.org/a%2Fb >'],
			['a/b', 'a%2Fb'],
			['a.md?one', 'a.md?two'],
			['a.md "first"', 'a.md "second"'],
			['a.md', 'a.md "title"'],
		]) {
			const doc = new InMemoryDocument(workspacePath('test.md'), `[a](${target}) [b](${other}) [c](${target})`);
			const actions = await getActions(store, doc, lsp.Position.create(0, 4));
			assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines(`[a][def] [b](${other}) [c][def]`, '', `[def]: ${target}`));
		}
	}));

	test('Extract should not turn whitespace-only destinations into definitions', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), '[a](\u00a0) [b](< >) [c](test.md)');
		assertActiveActionCount(await getActions(store, doc, lsp.Position.create(0, 4)), 0);
		const actions = await getActions(store, doc, doc.positionAt(doc.getText().indexOf('test.md')));
		assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines('[a](\u00a0) [b](< >) [c][def]', '', '[def]: test.md'));
	}));

	test('Cleanup should keep a definition extracted from a link with empty text', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), '[](./target.md)');
		const workspace = store.add(new InMemoryWorkspace([doc]));
		const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
		const actions = await service.getCodeActions(doc, lsp.Range.create(0, 4, 0, 4), { diagnostics: [], only: [lsp.CodeActionKind.RefactorExtract] }, noopToken);
		workspace.updateDocument(doc.replaceContents(applyActionEdit(doc, actions[0])));
		assert.strictEqual(doc.getText(), joinLines('[][def]', '', '[def]: ./target.md'));
		assert.deepStrictEqual(await service.organizeLinkDefinitions(doc, { removeUnused: true }, noopToken), []);
	}));

	test('Extracted destinations with Unicode spaces should still resolve', withStore(async (store) => {
		for (const href of ['https://example.org/a\u00a0b', '/url\u00a0"title"']) {
			const doc = new InMemoryDocument(workspacePath('test.md'), `[a](${href})`);
			const workspace = store.add(new InMemoryWorkspace([doc]));
			const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
			const actions = await service.getCodeActions(doc, lsp.Range.create(0, 4, 0, 4), { diagnostics: [], only: [lsp.CodeActionKind.RefactorExtract] }, noopToken);
			workspace.updateDocument(doc.replaceContents(applyActionEdit(doc, actions[0])));
			assert.deepStrictEqual((await service.getDocumentLinks(doc, noopToken)).map(link => doc.getText(link.range)), ['def', href]);
		}
	}));

	test('Extract should protect unresolved HTML attributes without workspace folders', withStore(async (store) => {
		const text = '[<img src="/cat.png">](page.md)';
		const doc = new InMemoryDocument(workspacePath('test.md'), text);
		const workspace = store.add(new InMemoryWorkspace([doc], { roots: [] }));
		const service = store.add(createLanguageService({ workspace, parser: createNewMarkdownEngine(), logger: nulLogger }));
		const links = await service.getDocumentLinks(doc, noopToken);
		assert.deepStrictEqual(links.map(link => doc.getText(link.range)), ['page.md']);

		const pos = doc.positionAt(text.indexOf('cat.png'));
		const actions = await service.getCodeActions(doc, lsp.Range.create(pos, pos), { diagnostics: [], only: [lsp.CodeActionKind.RefactorExtract] }, noopToken);
		assertActiveActionCount(actions, 0);
	}));

	test('Extract should distinguish escaped HTML from a tag after a literal backslash', withStore(async (store) => {
		for (const value of ['[x](cat.png)', '"[x](cat.png)"']) {
			const escaped = String.raw`text \<img src=${value}>`;
			const html = String.raw`text \\<img src=${value}>`;
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(escaped, html, '[outside](cat.png)'));
			const expected = joinLines(escaped.replace('(cat.png)', '[def]'), html, '[outside][def]', '', '[def]: cat.png');
			const onLink = await getActions(store, doc, doc.positionAt(escaped.indexOf('cat.png')));
			assertActiveActionCount(onLink, 1);
			assert.strictEqual(applyActionEdit(doc, onLink[0]), expected);
			assertActiveActionCount(await getActions(store, doc, { line: 1, character: html.indexOf('cat.png') }), 0);
			const outside = await getActions(store, doc, { line: 2, character: 2 });
			assert.strictEqual(applyActionEdit(doc, outside[0]), expected);
		}
	}));

	test('Extract should neither select nor rewrite Markdown syntax in HTML attributes', withStore(async (store) => {
		for (const [html, href] of [
			['text <img src=other.png> <img src=[x](cat.png)> <img src="[x](cat.png)">', 'cat.png'],
			['text <a href=<https://example.com>>link</a>', 'https://example.com'],
			['text <img alt="<https://example.com>"> <i title="<https://example.com>">', 'https://example.com'],
		]) {
			const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(html, `[outside](${href})`));
			assertActiveActionCount(await getActions(store, doc, doc.positionAt(html.indexOf(href))), 0);
			const actions = await getActions(store, doc, { line: 1, character: 2 });
			assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines(html, '[outside][def]', '', `[def]: ${href}`));
		}
	}));

	test('Extract should treat HTML inside a Markdown title as text', withStore(async (store) => {
		const target = `page.md '<img src="cat.png">'`;
		const text = `[link](${target})`;
		const doc = new InMemoryDocument(workspacePath('test.md'), text);
		const actions = await getActions(store, doc, doc.positionAt(text.indexOf('cat.png')));
		assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines('[link][def]', '', `[def]: ${target}`));
	}));

	test('Extract should extract entire autolink', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`Lorem <https://daringfireball.net/projects/markdown> dolor`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 20 });
		assertActiveActionCount(actions, 1);

		const newContent = applyActionEdit(doc, actions[0]);
		assert.strictEqual(newContent, joinLines(
			`Lorem [def] dolor`,
			``,
			`[def]: https://daringfireball.net/projects/markdown`,
		));
	}));
});
