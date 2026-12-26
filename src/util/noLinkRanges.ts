/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { Token } from '../parser.js';
import { isBefore } from '../types/position.js';
import { rangeContains } from '../types/range.js';
import { ITextDocument } from '../types/textDocument.js';

const inlineCodePattern = /(?<!`)(`+)((?:.+?|.*?(?:(?:\r?\n).+?)*?)(?:\r?\n)?\1)(?!`)/gm;

class InlineRanges {

	public static create() {
		return new InlineRanges();
	}

	readonly #map: Map</* line number */ number, lsp.Range[]>;

	private constructor(data?: ReadonlyMap<number, lsp.Range[]>) {
		this.#map = new Map(data);
	}

	public get(line: number): lsp.Range[] {
		return this.#map.get(line) || [];
	}

	public add(range: lsp.Range): void {
		// Register the range for all lines that it covers
		for (let line = range.start.line; line <= range.end.line; line++) {
			let ranges = this.#map.get(line);
			if (!ranges) {
				ranges = [];
				this.#map.set(line, ranges);
			}
			ranges.push(range);
		}
	}

	public concat(newRanges: Iterable<lsp.Range>): InlineRanges {
		const result = new InlineRanges(this.#map);
		for (const range of newRanges) {
			result.add(range);
		}
		return result;
	}
}

export class NoLinkRanges {
	public static compute(tokens: readonly Token[], document: ITextDocument): NoLinkRanges {
		const multiline = tokens
			.filter(t => (t.type === 'code_block' || t.type === 'fence' || t.type === 'html_block') && !!t.map)
			.map(t => ({ type: t.type, range: t.map as [number, number] }));

		const inlineRanges = InlineRanges.create();
		const text = document.getText();
		for (const match of text.matchAll(inlineCodePattern)) {
			const startOffset = match.index ?? 0;
			const startPosition = document.positionAt(startOffset);
			inlineRanges.add(lsp.Range.create(startPosition, document.positionAt(startOffset + match[0].length)));
		}
		// Inline HTML cannot cross a paragraph boundary. Ignore escaped openers
		// and openers in code, without consuming a later valid comment.
		const openers = /<!--/g;
		for (let match = openers.exec(text); match; match = openers.exec(text)) {
			const startOffset = match.index;
			const start = document.positionAt(startOffset);
			let backslashes = 0;
			for (let i = startOffset - 1; i >= 0 && text[i] === '\\'; i--) {
				backslashes++;
			}
			if (backslashes % 2 || multiline.some(({ range }) => start.line >= range[0] && start.line < range[1]) ||
				inlineRanges.get(start.line).some(range => rangeContains(range, start) && isBefore(start, range.end))) {
				continue;
			}
			const tail = text.slice(openers.lastIndex);
			const end = /-->|\r?\n[ \t]*\r?\n/.exec(tail);
			if (!end || end[0] !== '-->') {
				continue;
			}
			const endOffset = openers.lastIndex + end.index + end[0].length;
			inlineRanges.add(lsp.Range.create(start, document.positionAt(endOffset)));
			openers.lastIndex = endOffset;
		}

		return new NoLinkRanges(multiline, inlineRanges);
	}

	private constructor(
		/**
		 * Block element ranges, such as code blocks. Represented by [line_start, line_end).
		 */
		public readonly multiline: ReadonlyArray<{ type: string, range: [number, number] }>,

		/**
		 * Inline code spans where links should not be detected
		 */
		public readonly inline: InlineRanges,
	) { }

	contains(position: lsp.Position, excludeType = ''): boolean {
		return this.multiline.some(({ type, range }) => type !== excludeType && position.line >= range[0] && position.line < range[1]) ||
			!!this.inline.get(position.line)?.some(inlineRange => rangeContains(inlineRange, position) && isBefore(position, inlineRange.end));
	}

	concatInline(inlineRanges: Iterable<lsp.Range>): NoLinkRanges {
		return new NoLinkRanges(this.multiline, this.inline.concat(inlineRanges));
	}
}
