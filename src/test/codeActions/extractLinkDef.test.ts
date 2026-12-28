/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { getLsConfiguration } from '../../config.js';
import { MdExtractLinkDefinitionCodeActionProvider } from '../../languageFeatures/codeActions/extractLinkDef.js';
import { MdLinkProvider } from '../../languageFeatures/documentLinks.js';
import { MdTableOfContentsProvider } from '../../tableOfContents.js';
import { InMemoryDocument } from '../../types/inMemoryDocument.js';
import { noopToken } from '../../util/cancellation.js';
import { createNewMarkdownEngine } from '../engine.js';
import { InMemoryWorkspace } from '../inMemoryWorkspace.js';
import { nulLogger } from '../nulLogging.js';
import { applyActionEdit, DisposableStore, joinLines, withStore, workspacePath } from '../util.js';

async function getActions(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position | lsp.Range): Promise<lsp.CodeAction[]> {
	const workspace = store.add(new InMemoryWorkspace([doc]));
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration({});

	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
	const provider = new MdExtractLinkDefinitionCodeActionProvider(linkProvider);
	return provider.getActions(doc, lsp.Range.is(pos) ? pos : lsp.Range.create(pos, pos), lsp.CodeActionContext.create([], undefined, undefined), noopToken);
}

function assertActiveActionCount(actions: readonly lsp.CodeAction[], expectedCount: number) {
	assert.strictEqual(actions.filter(action => !action.disabled).length, expectedCount);
}

suite('Extract link definition code action', () => {
	for (const href of ['cat.png', 'https://example.com/cat.png']) {
		for (const quote of ['"', '\'']) {
			const html = `text <img src=${quote}[x](${href})${quote}> text`;
			test(`Should not select Markdown syntax in HTML attribute: ${html}`, withStore(async (store) => {
				const doc = new InMemoryDocument(workspacePath('test.md'), html);
				assertActiveActionCount(await getActions(store, doc, doc.positionAt(html.indexOf(href) + 1)), 0);
			}));
			test(`Should not rewrite Markdown syntax in HTML attribute: ${html}`, withStore(async (store) => {
				const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(`[outside](${href})`, '', html));
				const actions = await getActions(store, doc, { line: 0, character: 3 });
				assertActiveActionCount(actions, 1);
				assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines('[outside][def]', '', html, '', `[def]: ${href}`));
			}));
		}
	}

	for (const quote of ['"', '\'']) {
		const text = `[<img src=${quote}cat.png${quote}>](page.md)`;
		test(`Should not fall back to enclosing Markdown link from HTML attribute: ${quote}`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			assertActiveActionCount(await getActions(store, doc, doc.positionAt(text.indexOf('cat.png') + 1)), 0);
		}));
		test(`Should not fall back to enclosing Markdown link from an attribute selection: ${quote}`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			const offset = text.indexOf('cat.png');
			const selection = lsp.Range.create(doc.positionAt(offset), doc.positionAt(offset + 'cat.png'.length));
			assertActiveActionCount(await getActions(store, doc, selection), 0);
		}));
		for (const wholeSelection of [false, true]) {
			test(`Should extract enclosing Markdown link outside attribute: ${quote}, whole selection ${wholeSelection}`, withStore(async (store) => {
				const doc = new InMemoryDocument(workspacePath('test.md'), text);
				const selection = wholeSelection ? lsp.Range.create(doc.positionAt(0), doc.positionAt(text.length)) : doc.positionAt(text.indexOf('page.md') + 1);
				const actions = await getActions(store, doc, selection);
				assertActiveActionCount(actions, 1);
				assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines(`[<img src=${quote}cat.png${quote}>][def]`, '', '[def]: page.md'));
			}));
		}
	}

	const autoHtml = 'text <a href="<https://example.com>">text</a> text';
	test('Should not select an autolink inside an HTML attribute', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), autoHtml);
		assertActiveActionCount(await getActions(store, doc, doc.positionAt(autoHtml.indexOf('https:') + 1)), 0);
	}));
	test('Should not rewrite an autolink inside an HTML attribute', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines('[outside](https://example.com)', '', autoHtml));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);
		assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines('[outside][def]', '', autoHtml, '', '[def]: https://example.com'));
	}));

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

	for (const href of ['./img.png', 'https://example.com/img.png']) {
		for (const html of [
			`<a href="${href}">text</a>`,
			`<img src='${href}' alt="image">`,
			`<div>\n<a href="${href}">text</a>\n</div>`,
			`text <img src="${href}" alt="image"> text`,
		]) {
			test(`Should not extract HTML link: ${html}`, withStore(async (store) => {
				const doc = new InMemoryDocument(workspacePath('test.md'), html);
				const actions = await getActions(store, doc, doc.positionAt(html.indexOf(href) + 1));
				assert.strictEqual(actions.length, 1);
				assertActiveActionCount(actions, 0);
				assert.strictEqual(actions[0].disabled?.reason, MdExtractLinkDefinitionCodeActionProvider.notOnLinkAction.disabled!.reason);
			}));

			test(`Should preserve matching HTML link when extracting Markdown link: ${html}`, withStore(async (store) => {
				const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
					`[text](${href})`,
					``,
					html,
				));
				const actions = await getActions(store, doc, { line: 0, character: 3 });
				assertActiveActionCount(actions, 1);
				assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines(
					`[text][def]`,
					``,
					html,
					``,
					`[def]: ${href}`,
				));
			}));
		}
	}

	test('Should not extract HTML link even when a matching Markdown link exists', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](https://example.com)`,
			``,
			`<a href="https://example.com">text</a>`,
		));
		const actions = await getActions(store, doc, { line: 2, character: 12 });
		assertActiveActionCount(actions, 0);
	}));

	test('Should extract matching Markdown links and autolinks without changing HTML attributes', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`<https://example.com>`,
			`[text](https://example.com) ![alt](https://example.com)`,
			`<a href="https://example.com">text</a> <img src="https://example.com">`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 5 });
		assertActiveActionCount(actions, 1);
		assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines(
			`[def]`,
			`[text][def] ![alt][def]`,
			`<a href="https://example.com">text</a> <img src="https://example.com">`,
			``,
			`[def]: https://example.com`,
		));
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
