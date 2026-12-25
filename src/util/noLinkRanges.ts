/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { Token } from '../parser.js';
import { comparePosition, isBefore } from '../types/position.js';
import { ITextDocument } from '../types/textDocument.js';

const inlineCodePattern = /(?<!`)(`+)((?:.+?|.*?(?:(?:\r?\n).+?)*?)(?:\r?\n)?\1)(?!`)/gm;

export class NoLinkRanges {
	public static compute(tokens: readonly Token[], document: ITextDocument): NoLinkRanges {
		const multiline = tokens
			.filter(t => (t.type === 'code_block' || t.type === 'fence' || t.type === 'html_block') && !!t.map)
			.map(t => ({ type: t.type, range: t.map as [number, number] }));

		const inlineRanges: lsp.Range[] = [];
		const text = document.getText();
		for (const match of text.matchAll(inlineCodePattern)) {
			const startOffset = match.index ?? 0;
			const startPosition = document.positionAt(startOffset);
			inlineRanges.push(lsp.Range.create(startPosition, document.positionAt(startOffset + match[0].length)));
		}

		return new NoLinkRanges(multiline, inlineRanges);
	}

	/**
	 * Sorted, non-overlapping ranges with inclusive ends.
	 */
	readonly #inline: readonly lsp.Range[];

	private constructor(
		/**
		 * Block element ranges, such as code blocks. Represented by [line_start, line_end).
		 */
		public readonly multiline: ReadonlyArray<{ type: string, range: [number, number] }>,
		inline: readonly lsp.Range[],
	) {
		this.#inline = inline;
	}

	contains(position: lsp.Position, excludeType = ''): boolean {
		if (this.multiline.some(({ type, range }) => type !== excludeType && position.line >= range[0] && position.line < range[1])) {
			return true;
		}

		let low = 0;
		let high = this.#inline.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const range = this.#inline[mid];
			if (isBefore(position, range.start)) {
				high = mid;
			} else if (isBefore(range.end, position)) {
				low = mid + 1;
			} else {
				return true;
			}
		}
		return false;
	}

	concatInline(inlineRanges: readonly lsp.Range[]): NoLinkRanges {
		if (!inlineRanges.length) {
			return this;
		}

		// Nested images and code spans can overlap their containing links. Merge
		// into the new array without modifying ranges shared with other passes.
		const ranges = this.#inline.concat(inlineRanges).sort((a, b) => comparePosition(a.start, b.start));
		let count = 0;
		for (const range of ranges) {
			const previous = ranges[count - 1];
			if (!previous || isBefore(previous.end, range.start)) {
				ranges[count++] = range;
			} else if (isBefore(previous.end, range.end)) {
				ranges[count - 1] = { start: previous.start, end: range.end };
			}
		}
		ranges.length = count;
		return new NoLinkRanges(this.multiline, ranges);
	}
}
