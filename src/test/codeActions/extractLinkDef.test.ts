/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as assert from 'assert';
import MarkdownIt from 'markdown-it';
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

async function getActions(store: DisposableStore, doc: InMemoryDocument, pos: lsp.Position): Promise<lsp.CodeAction[]> {
	const workspace = store.add(new InMemoryWorkspace([doc]));
	const engine = createNewMarkdownEngine();
	const config = getLsConfiguration({});

	const tocProvider = store.add(new MdTableOfContentsProvider(engine, workspace, nulLogger));
	const linkProvider = store.add(new MdLinkProvider(config, engine, workspace, tocProvider, nulLogger));
	const provider = new MdExtractLinkDefinitionCodeActionProvider(linkProvider);
	return provider.getActions(doc, lsp.Range.create(pos, pos), lsp.CodeActionContext.create([], undefined, undefined), noopToken);
}

function assertActiveActionCount(actions: readonly lsp.CodeAction[], expectedCount: number) {
	assert.strictEqual(actions.filter(action => !action.disabled).length, expectedCount);
}

suite('Extract link definition code action', () => {
	for (const text of [
		'> [ref]: <https://example.com>',
		'[ref]: /target\n  "title <https://example.com>"',
	]) {
		test(`Should not extract parser-consumed definition content: ${text}`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			const actions = await getActions(store, doc, doc.positionAt(text.indexOf('https:') + 1));
			assertActiveActionCount(actions, 0);
		}));
	}
	for (const suffix of ['', ' "title"']) {
		test(`Should extract a real autolink after an invalid definition prefix: ${suffix}`, withStore(async (store) => {
			const doc = new InMemoryDocument(workspacePath('test.md'), `[ref]: /target${suffix} <https://example.com>`);
			const actions = await getActions(store, doc, doc.positionAt(doc.getText().indexOf('https:') + 1));
			assertActiveActionCount(actions, 1);
			const edited = applyActionEdit(doc, actions[0]);
			assert.strictEqual(edited, joinLines(`[ref]: /target${suffix} [def]`, '', '[def]: https://example.com'));
			assert.match(new MarkdownIt().render(edited), /href="https:\/\/example\.com"/);
		}));
	}
	for (const before of ['[existing]: /other\n\n', '']) {
		test(`Extraction ignores a trailing definition-like paragraph when finding the insertion block: ${!!before}`, withStore(async (store) => {
			const text = before + '[first]: /target <https://example.com>\n[last]: /target <https://other.example>';
			const doc = new InMemoryDocument(workspacePath('test.md'), text);
			const actions = await getActions(store, doc, doc.positionAt(text.indexOf('https://example.com') + 1));
			assertActiveActionCount(actions, 1);
			const edited = applyActionEdit(doc, actions[0]);
			assert.strictEqual(edited, before + '[first]: /target [def]\n[last]: /target <https://other.example>\n\n[def]: https://example.com');
			const rendered = new MarkdownIt().render(edited);
			assert.match(rendered, /href="https:\/\/example\.com"/);
			assert.match(rendered, /href="https:\/\/other\.example"/);
		}));
	}
	test('Should extract a restored autolink into an existing valid definition block', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines('[ref]: /target <https://example.com>', '', '[existing]: /other'));
		const actions = await getActions(store, doc, { line: 0, character: 20 });
		assertActiveActionCount(actions, 1);
		assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines('[ref]: /target [def]', '', '[existing]: /other', '[def]: https://example.com'));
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

	for (const prefix of ['', '!']) {
		for (const title of ['', ' "title"']) {
			for (const onDestination of [false, true]) {
				test(`Extract should handle angle bracket ${prefix || 'normal'} link ${title} from ${onDestination ? 'destination' : 'text'}`, withStore(async (store) => {
					const text = `${prefix}[text](<https://example.com>${title})`;
					const doc = new InMemoryDocument(workspacePath('test.md'), text);
					const actions = await getActions(store, doc, doc.positionAt(onDestination ? text.indexOf('https:') + 1 : 3));
					assertActiveActionCount(actions, 1);
					assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines(
						`${prefix}[text][def]`,
						``,
						`[def]: <https://example.com>${title}`,
					));
				}));
			}
		}
	}

	test('Extract should handle matching bracketed links and standalone autolinks', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), joinLines(
			`[text](<https://example.com>)`,
			`![alt](<https://example.com>) <https://example.com>`,
		));
		const actions = await getActions(store, doc, { line: 0, character: 3 });
		assertActiveActionCount(actions, 1);
		assert.strictEqual(applyActionEdit(doc, actions[0]), joinLines(
			`[text][def]`,
			`![alt][def] [def]`,
			``,
			`[def]: <https://example.com>`,
		));
	}));

	test('Extract should be disabled on angle bracket reference definition destinations', withStore(async (store) => {
		const doc = new InMemoryDocument(workspacePath('test.md'), `[ref]: <https://example.com>`);
		const actions = await getActions(store, doc, { line: 0, character: 12 });
		assertActiveActionCount(actions, 0);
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
