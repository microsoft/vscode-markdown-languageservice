/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { Token } from '../parser.js';
import { comparePosition, isBefore } from '../types/position.js';
import { ITextDocument } from '../types/textDocument.js';
import { maxLspUInt } from './number.js';

const inlineCodePattern = /(?<!`)(`+)((?:.+?|.*?(?:(?:\r?\n).+?)*?)(?:\r?\n)?\1)(?!`)/gm;

// Nested links and code spans can overlap. Never extend the original source ranges.
function mergeRanges(ranges: lsp.Range[]): lsp.Range[] {
	if (ranges.length < 2) {
		return ranges;
	}
	ranges.sort((a, b) => comparePosition(a.start, b.start));
	const result: lsp.Range[] = [];
	for (const range of ranges) {
		const last = result.at(-1);
		if (!last || isBefore(last.end, range.start)) {
			result.push(range);
		} else if (isBefore(last.end, range.end)) {
			result[result.length - 1] = { start: last.start, end: range.end };
		}
	}
	return result;
}

function contains(ranges: readonly lsp.Range[], position: lsp.Position): boolean {
	let low = 0;
	let high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (!isBefore(position, ranges[mid].end)) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}
	return low < ranges.length && !isBefore(position, ranges[low].start);
}

export class NoLinkRanges {
	public static compute(tokens: readonly Token[], document: ITextDocument): NoLinkRanges {
		const ranges: lsp.Range[] = [];
		const htmlBlocks: lsp.Range[] = [];
		for (const { type, map } of tokens) {
			if (map && (type === 'code_block' || type === 'fence' || type === 'html_block' || type === 'front_matter')) {
				const target = type === 'html_block' ? htmlBlocks : ranges;
				target.push(lsp.Range.create(map[0], 0, map[1] - 1, maxLspUInt));
			}
		}
		const text = document.getText();
		for (const match of text.matchAll(inlineCodePattern)) {
			const startOffset = match.index ?? 0;
			const startPosition = document.positionAt(startOffset);
			ranges.push(lsp.Range.create(startPosition, document.positionAt(startOffset + match[0].length)));
		}
		// Inline HTML cannot cross a paragraph boundary. Ignore escaped openers
		// and openers in code, without consuming a later valid comment.
		const excludedOpeners = mergeRanges([...ranges, ...htmlBlocks]);
		const openers = /<!--/g;
		for (let match = openers.exec(text); match; match = openers.exec(text)) {
			const startOffset = match.index;
			const start = document.positionAt(startOffset);
			let backslashes = 0;
			for (let i = startOffset - 1; i >= 0 && text[i] === '\\'; i--) {
				backslashes++;
			}
			if (backslashes % 2 || contains(excludedOpeners, start)) {
				continue;
			}
			const tail = text.slice(openers.lastIndex);
			const end = /-->|\r?\n[ \t]*\r?\n/.exec(tail);
			if (!end || end[0] !== '-->') {
				continue;
			}
			const endOffset = openers.lastIndex + end.index + end[0].length;
			ranges.push(lsp.Range.create(start, document.positionAt(endOffset)));
			openers.lastIndex = endOffset;
		}

		return new NoLinkRanges(mergeRanges(ranges), mergeRanges(htmlBlocks));
	}

	readonly #ranges: readonly lsp.Range[];
	readonly #htmlBlocks: readonly lsp.Range[];

	private constructor(ranges: readonly lsp.Range[], htmlBlocks: readonly lsp.Range[]) {
		this.#ranges = ranges;
		this.#htmlBlocks = htmlBlocks;
	}

	contains(position: lsp.Position, excludeType?: 'html_block'): boolean {
		return contains(this.#ranges, position) || (!excludeType && contains(this.#htmlBlocks, position));
	}

	concatInline(inlineRanges: readonly lsp.Range[]): NoLinkRanges {
		return inlineRanges.length ? new NoLinkRanges(mergeRanges(this.#ranges.concat(inlineRanges)), this.#htmlBlocks) : this;
	}
}
