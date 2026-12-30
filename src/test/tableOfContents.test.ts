/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { TableOfContents } from '../tableOfContents.js';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { ITextDocument } from '../types/textDocument.js';
import { noopToken } from '../util/cancellation.js';
import { URI } from '../util/vscodeUri.js';
import { createNewMarkdownEngine } from './engine.js';
import { joinLines } from './util.js';


const testFileName = URI.file('test.md');

function createToc(doc: ITextDocument): Promise<TableOfContents> {
	const engine = createNewMarkdownEngine();
	return TableOfContents.create(engine, doc, noopToken);
}

suite('Table of contents', () => {
	test('Lookup should not return anything for empty document', async () => {
		const doc = new InMemoryDocument(testFileName, '');
		const provider = await createToc(doc);

		assert.strictEqual(provider.lookupByFragment(''), undefined);
		assert.strictEqual(provider.lookupByFragment('foo'), undefined);
	});

	test('Lookup should not return anything for document with no headers', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`a *b*`,
			`c`,
		));
		const provider = await createToc(doc);

		assert.strictEqual(provider.lookupByFragment(''), undefined);
		assert.strictEqual(provider.lookupByFragment('foo'), undefined);
		assert.strictEqual(provider.lookupByFragment('a'), undefined);
		assert.strictEqual(provider.lookupByFragment('b'), undefined);
	});

	test('Lookup should return basic #header', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# a`,
			`x`,
			`# c`,
		));
		const provider = await createToc(doc);

		{
			const entry = provider.lookupByFragment('a');
			assert.ok(entry);
			assert.strictEqual(entry!.declarationLocation.range.start.line, 0);
		}
		{
			assert.strictEqual(provider.lookupByFragment('x'), undefined);
		}
		{
			const entry = provider.lookupByFragment('c');
			assert.ok(entry);
			assert.strictEqual(entry!.declarationLocation.range.start.line, 2);
		}
	});

	test('Lookups should be case in-sensitive', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# fOo`,
			``,
		));
		const provider = await createToc(doc);

		assert.strictEqual((provider.lookupByFragment('fOo'))!.declarationLocation.range.start.line, 0);
		assert.strictEqual((provider.lookupByFragment('foo'))!.declarationLocation.range.start.line, 0);
		assert.strictEqual((provider.lookupByFragment('FOO'))!.declarationLocation.range.start.line, 0);
	});

	test('Header ranges should preserve containers when the parser omits inline tokens', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`> # C# ###`,
			``,
			`> 1. Foo`,
			`>    More`,
			`>    ===`,
		));
		const engine = createNewMarkdownEngine();
		const tokens = (await engine.tokenize(doc)).filter(token => token.type !== 'inline');
		const toc = await TableOfContents.create({ ...engine, tokenize: async () => tokens }, doc, noopToken);

		const titles = toc.entries.map(entry => {
			assert.ok(entry.kind === 'header');
			return doc.getText(entry.idDeclarationLocation.range);
		});
		assert.deepStrictEqual(titles, ['C#', 'Foo\n>    More']);
	});

	test('should handle special characters #44779', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# Indentação`,
			``,
		));
		const provider = await createToc(doc);

		assert.strictEqual((provider.lookupByFragment('indentação'))!.declarationLocation.range.start.line, 0);
	});

	test('should handle special characters 2, #48482', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# Инструкция - Делай Раз, Делай Два`,
			``,
		));
		const provider = await createToc(doc);

		assert.strictEqual((provider.lookupByFragment('инструкция---делай-раз-делай-два'))!.declarationLocation.range.start.line, 0);
	});

	test('should handle special characters 3, #37079', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`## Header 2`,
			`### Header 3`,
			`## Заголовок 2`,
			`### Заголовок 3`,
			`### Заголовок Header 3`,
			`## Заголовок`,
		));

		const provider = await createToc(doc);

		assert.strictEqual((provider.lookupByFragment('header-2'))!.declarationLocation.range.start.line, 0);
		assert.strictEqual((provider.lookupByFragment('header-3'))!.declarationLocation.range.start.line, 1);
		assert.strictEqual((provider.lookupByFragment('Заголовок-2'))!.declarationLocation.range.start.line, 2);
		assert.strictEqual((provider.lookupByFragment('Заголовок-3'))!.declarationLocation.range.start.line, 3);
		assert.strictEqual((provider.lookupByFragment('Заголовок-header-3'))!.declarationLocation.range.start.line, 4);
		assert.strictEqual((provider.lookupByFragment('Заголовок'))!.declarationLocation.range.start.line, 5);
	});

	test('Lookup should support suffixes for repeated headers', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# a`,
			`# a`,
			`## a`,
		));
		const provider = await createToc(doc);

		{
			const entry = provider.lookupByFragment('a');
			assert.ok(entry);
			assert.strictEqual(entry!.declarationLocation.range.start.line, 0);
		}
		{
			const entry = provider.lookupByFragment('a-1');
			assert.ok(entry);
			assert.strictEqual(entry!.declarationLocation.range.start.line, 1);
		}
		{
			const entry = provider.lookupByFragment('a-2');
			assert.ok(entry);
			assert.strictEqual(entry!.declarationLocation.range.start.line, 2);
		}
	});

	test('Suffixed slugs of repeated headers should not collide with other headers', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# Foo`,
			`# Foo`,
			`# Foo 1`,
			`# Foo-2`,
			`# Foo`,
		));
		const provider = await createToc(doc);

		assert.deepStrictEqual(
			provider.entries.map(entry => entry.slug.value),
			['foo', 'foo-1', 'foo-1-1', 'foo-2', 'foo-3']);
	});

	test('Repeated headers should skip a suffix claimed by an earlier header and continue numbering', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# a-1`,
			`# a`,
			`# a`,
			`# a`,
		));
		const provider = await createToc(doc);

		assert.deepStrictEqual(
			provider.entries.map(entry => entry.slug.value),
			['a-1', 'a', 'a-2', 'a-3']);
	});

	test('Should preserve underscores in headers', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# A_B c`,
		));
		const provider = await createToc(doc);

		assert.strictEqual(provider.entries.length, 1);
		assert.strictEqual(provider.entries[0].slug.value, 'a_b-c');
	});

	test('Should ignore italics when creating slug', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# _A_B c_`,
		));
		const provider = await createToc(doc);

		assert.strictEqual(provider.entries.length, 1);
		assert.strictEqual(provider.entries[0].slug.value, 'a_b-c');
	});

	test('Should ignore inline code when creating slug', async () => {
		const doc = new InMemoryDocument(testFileName, joinLines(
			`# a \`b\` c`,
		));
		const provider = await createToc(doc);

		assert.strictEqual(provider.entries.length, 1);
		assert.strictEqual(provider.entries[0].slug.value, 'a-b-c');
	});
});
