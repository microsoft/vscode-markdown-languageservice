/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as lsp from 'vscode-languageserver-protocol';
import { InMemoryDocument } from '../types/inMemoryDocument.js';
import { NoLinkRanges } from '../util/noLinkRanges.js';
import { workspacePath } from './util.js';

suite('No link range isolation', () => {
	function createRanges(): NoLinkRanges {
		return NoLinkRanges.compute([], new InMemoryDocument(workspacePath('test.md'), '`code` tail\nblank\n`more` tail'));
	}

	for (const line of [0, 2]) {
		test(`Concatenation does not alter source ranges on line ${line}`, () => {
			const source = createRanges();
			const result = source.concatInline([lsp.Range.create(line, 7, line, 11)]);
			assert.strictEqual(result.contains({ line, character: 8 }), true);
			assert.strictEqual(source.contains({ line, character: 8 }), false);
			assert.strictEqual(result.contains({ line, character: 2 }), true);
			assert.strictEqual(source.contains({ line, character: 2 }), true);
		});

		test(`Derived branches do not alter each other on line ${line}`, () => {
			const source = createRanges();
			const first = source.concatInline([lsp.Range.create(line, 7, line, 8)]);
			const second = source.concatInline([lsp.Range.create(line, 10, line, 11)]);
			assert.strictEqual(first.contains({ line, character: 10 }), false);
			assert.strictEqual(second.contains({ line, character: 7 }), false);
		});

		test(`Empty concatenation remains isolated from later additions on line ${line}`, () => {
			const source = createRanges();
			const copy = source.concatInline([]);
			const result = copy.concatInline([lsp.Range.create(line, 7, line, 11)]);
			assert.strictEqual(result.contains({ line, character: 8 }), true);
			assert.strictEqual(copy.contains({ line, character: 8 }), false);
			assert.strictEqual(source.contains({ line, character: 8 }), false);
		});
	}

	test('Multiline additions do not extend source ranges on any covered line', () => {
		const source = createRanges();
		const result = source.concatInline([lsp.Range.create(0, 7, 2, 10)]);
		for (const position of [{ line: 0, character: 8 }, { line: 1, character: 2 }, { line: 2, character: 8 }]) {
			assert.strictEqual(result.contains(position), true);
			assert.strictEqual(source.contains(position), false);
		}
	});
});
