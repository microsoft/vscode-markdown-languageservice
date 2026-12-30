/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { Token } from '../parser.js';
import { getLine, ITextDocument } from '../types/textDocument.js';
import { scanLinkDefinitions } from './linkDefinitions.js';
import { NoLinkRanges } from './noLinkRanges.js';

export function isEscaped(text: string, offset: number): boolean {
	let start = offset;
	while (text[start - 1] === '\\') {
		--start;
	}
	return (offset - start) % 2 !== 0;
}

export interface InlineTarget {
	readonly start: number;
	readonly end: number;
	readonly hrefStart: number;
	readonly hrefEnd: number;
	readonly title?: readonly [number, number];
}

// Search for delimiters rather than repeating a regex group for every character of a large link.
function scanDelimited(text: string, start: number): number {
	let delimiter: RegExp;
	let close: string;
	switch (text[start]) {
		case '<': delimiter = /[<>\r\n]/g; close = '>'; break;
		case '[': delimiter = /[\[\]]/g; close = ']'; break;
		case '(': delimiter = /[()]/g; close = ')'; break;
		case '"': delimiter = /"/g; close = '"'; break;
		case '\'': delimiter = /'/g; close = '\''; break;
		default: return -1;
	}
	delimiter.lastIndex = start + 1;
	while (delimiter.test(text)) {
		const pos = delimiter.lastIndex - 1;
		if (text[pos] === '\r' || text[pos] === '\n' || !isEscaped(text, pos)) {
			return text[pos] === close ? pos + 1 : -1;
		}
	}
	return -1;
}

function skipWhitespace(text: string, start: number): number {
	const spaces = /[ \t\r\n]*/y;
	spaces.lastIndex = start;
	spaces.test(text);
	return spaces.lastIndex;
}

function scanTarget(text: string, start: number): InlineTarget | undefined {
	const hrefStart = skipWhitespace(text, start + 1);
	let pos = hrefStart;
	if (text[pos] === '<') {
		pos = scanDelimited(text, pos);
		if (pos < 0) {
			return;
		}
	} else {
		// Only ASCII space and control characters terminate a bare destination.
		// eslint-disable-next-line no-control-regex
		const plain = /[^\x00-\x20\x7f()\\]+/y;
		let depth = 0;
		while (pos < text.length && (depth || text[pos] !== ')')) {
			plain.lastIndex = pos;
			if (plain.test(text)) {
				pos = plain.lastIndex;
			} else if (text[pos] === '\\') {
				pos += /[()\\]/.test(text[pos + 1]) ? 2 : 1;
			} else if (text[pos] === '(') {
				// Match markdown-it's limit and bound lookahead for repeated unclosed targets.
				if (++depth > 32) {
					return;
				}
				++pos;
			} else if (text[pos] === ')') {
				--depth;
				++pos;
			} else {
				break;
			}
		}
		if (depth) {
			return;
		}
	}

	const hrefEnd = pos;
	if (text[pos] === ')') {
		return { start, end: pos + 1, hrefStart, hrefEnd };
	}
	pos = skipWhitespace(text, pos);
	let title: InlineTarget['title'];
	if (text[pos] !== ')') {
		if (pos === hrefEnd || !/["'(]/.test(text[pos])) {
			return;
		}
		const end = scanDelimited(text, pos);
		if (end < 0) {
			return;
		}
		title = [pos, end];
		pos = skipWhitespace(text, end);
	}
	if (text[pos] === ')') {
		return { start, end: pos + 1, hrefStart, hrefEnd, title };
	}
	return;
}

export interface Label {
	readonly start: number;
	readonly image: boolean;
	readonly parent?: Label;
	readonly alternativeOf?: Label;
	inHeading?: boolean;
	invalidated?: boolean;
	containsLink?: boolean;
	unresolved?: boolean;
	requiresDefinition?: boolean;
	close: number;
	target?: InlineTarget;
	referenceEnd?: number;
	reference?: { text: string; offset: number };
}

// Only spaces, tabs and line endings are padding in a reference label.
const unpaddedReferenceLabel = /[^ \t\r\n](?:.*[^ \t\r\n])?/s;

function readReference(text: string, start: number, end: number) {
	const match = unpaddedReferenceLabel.exec(text.slice(start, end));
	return match ? { text: match[0], offset: start + match.index } : undefined;
}

function invalidateEnclosingLinks(label: Label) {
	for (let parent = label.parent; parent && !parent.invalidated; parent = parent.parent) {
		if (parent.image) {
			// Only a rendered image can keep a link in its alt text from invalidating an outer link.
			parent.containsLink = true;
			break;
		}
		parent.invalidated = true;
	}
}

// Resolve at the closing bracket, before skipping any destination. A discarded
// candidate's parentheses, backticks and brackets are still ordinary Markdown.
function resolveLabel(label: Label, hasDefinition: (ref: string) => boolean) {
	if (label.invalidated) {
		return;
	}
	const previous = label.alternativeOf;
	if (previous && !previous.invalidated) {
		// Prefer the leftmost resolved pair. If neither resolves, keep the original diagnostic.
		if ((previous.reference && hasDefinition(previous.reference.text)) || (label.reference && !hasDefinition(label.reference.text))) {
			label.invalidated = true;
			return;
		}
		previous.invalidated = true;
	}
	if (!label.inHeading && !label.requiresDefinition && (!label.parent || label.image)) {
		return;
	}
	if (label.reference && !hasDefinition(label.reference.text)) {
		label.unresolved = true;
		return;
	}
	if (!label.image) {
		invalidateEnclosingLinks(label);
	}
}

export interface AutoLink {
	readonly start: number;
	readonly end: number;
}

// A candidate inside a destination can still render if the enclosing link is invalidated.
function findAutoLinks(document: ITextDocument, blocks: NoLinkRanges): AutoLink[] {
	const text = document.getText();
	const links: AutoLink[] = [];
	if (text.includes('<')) {
		// eslint-disable-next-line no-control-regex
		const pattern = /<[a-z][a-z\d+.-]{1,31}:[^<>\x00-\x20]*>/gi;
		for (const match of text.matchAll(pattern)) {
			if (!isEscaped(text, match.index) && !blocks.containsOffset(document, match.index)) {
				links.push({ start: match.index, end: match.index + match[0].length });
			}
		}
	}
	return links;
}

interface InlineHtml {
	readonly map: readonly number[];
	readonly lines: readonly string[];
}

function matchInlineHtml(document: ITextDocument, text: string, start: number, line: number, { lines, map }: InlineHtml): number | undefined {
	if (!text.startsWith(lines[0], start)) {
		return;
	}
	const end = start + lines[0].length;
	if (lines.length === 1) {
		return end;
	}
	// A resolved reference key may contain the same prefix as a later multiline tag.
	const lastLine = line + lines.length - 1;
	if ((text[end] !== '\r' && text[end] !== '\n') || lastLine >= map[1]) {
		return;
	}

	// Markdown strips container prefixes and may expand part of a tab into spaces.
	const source = getLine(document, lastLine);
	const last = lines[lines.length - 1];
	const tab = last.startsWith(' ') ? /^[ >]*\t/.exec(source) : undefined;
	const suffix = tab ? last.replace(/^[ \t]+/, '') : last;
	const index = source.indexOf(suffix, tab?.[0].length);
	return index < 0 ? undefined : document.offsetAt({ line: lastLine, character: index + suffix.length });
}

function collectHtml(tokens: readonly Token[], map: readonly number[], html: InlineHtml[], inTable: boolean) {
	for (const token of tokens) {
		if (token.type === 'html_inline') {
			// markdown-it removes one backslash before each pipe when splitting table cells.
			const source = inTable ? token.content.replaceAll('|', '\\|') : token.content;
			html.push({ map, lines: source.split('\n') });
		} else if (token.children) {
			collectHtml(token.children, map, html, inTable);
		}
	}
}

// Index runs in reverse so an unmatched opener never rescans the rest of the document.
function indexBackticks(text: string, start: number): Map<number, number[]> {
	const runs = new Map<number, number[]>();
	let pos = text.length;
	while (pos > start) {
		const end = text.lastIndexOf('`', pos - 1) + 1;
		if (end <= start) {
			break;
		}
		pos = end - 1;
		while (text[pos - 1] === '`') {
			--pos;
		}
		const length = end - pos;
		const ends = runs.get(length);
		if (ends) {
			ends.push(end);
		} else {
			runs.set(length, [end]);
		}
	}
	return runs;
}

function getLinkBlocks(tokens: readonly Token[]) {
	const blockStarts = new Set<number>();
	for (const token of tokens) {
		if (token.map) {
			blockStarts.add(token.map[0]);
			// Definitions may follow an inline block without emitting a token of their own.
			if (token.type === 'inline') {
				blockStarts.add(token.map[1]);
			}
		}
	}
	return { ranges: NoLinkRanges.fromBlocks(tokens), blockStarts };
}

/** Consume code, HTML and destinations in source order so their contents cannot open new constructs. */
export function scanLinks(document: ITextDocument, tokens: readonly Token[]) {
	const { ranges: blocks, blockStarts } = getLinkBlocks(tokens);
	const definitions = scanLinkDefinitions(document, tokens, blocks, blockStarts);
	const { hasDefinition } = definitions;
	const text = document.getText();
	const labels: Label[] = [];
	const autoLinks = findAutoLinks(document, blocks);
	if (!text.includes('[') && !text.includes('`') && !text.includes('<!--')) {
		return { labels, autoLinks, noLinkRanges: blocks, ...definitions };
	}

	const html: InlineHtml[] = [];
	const headingLines = new Set<number>();
	let row: number[] | null = null;
	for (const token of tokens) {
		if (token.type === 'heading_open' && token.map) {
			for (let line = token.map[0]; line < token.map[1]; ++line) {
				headingLines.add(line);
			}
		}
		// Table cells share their row's line map.
		if (token.type === 'tr_open') {
			row = token.map;
		} else if (token.type === 'tr_close') {
			row = null;
		}
		const map = token.map ?? row;
		if (map && token.type === 'inline' && token.children && token.content.includes('<')) {
			collectHtml(token.children, map, html, !!row);
		}
	}

	function crossesBlock(start: number, end: number): boolean {
		if (!text.slice(start, end).includes('\n')) {
			return false;
		}
		const last = document.positionAt(end).line;
		for (let line = document.positionAt(start).line + 1; line <= last; ++line) {
			if (blockStarts.has(line)) {
				return true;
			}
		}
		return false;
	}

	const ranges: lsp.Range[] = [];
	const stack: Label[] = [];
	const delimiter = html.length || autoLinks.length ? /[\[\]\n`<]/g : /[\[\]\n`]/g;
	const opener = html.length || autoLinks.length ? /[\[`<]/g : /[\[`]/g;
	let backticks: Map<number, number[]> | undefined;
	let htmlIndex = 0;
	let autoLinkIndex = 0;
	let lastBracket = -1;
	let pendingReference: Label | undefined;
	let pos = 0;

	function skipInline(end: number) {
		// A bracket inside code or HTML cannot close the second label. If that label
		// never closes, the first can still be a shortcut.
		const previous = stack.at(-1)?.alternativeOf;
		if (previous?.reference && previous.referenceEnd && previous.referenceEnd <= end) {
			previous.referenceEnd = undefined;
			const shortcut = readReference(text, previous.start + (previous.image ? 2 : 1), previous.close);
			previous.reference = shortcut && hasDefinition(shortcut.text) ? shortcut : undefined;
			previous.unresolved = !previous.reference;
		}
		pos = end;
	}

	while (pos < text.length) {
		const next = stack.length ? delimiter : opener;
		next.lastIndex = pos;
		if (!next.test(text)) {
			break;
		}
		pos = next.lastIndex;
		const start = pos - 1;
		const ch = text[start];
		if (ch === '\n') {
			if (blockStarts.has(document.positionAt(pos).line)) {
				stack.length = 0;
			}
			continue;
		}
		if (isEscaped(text, start) || blocks.containsOffset(document, start)) {
			continue;
		}
		if (ch === '`') {
			while (text[pos] === '`') {
				++pos;
			}
			backticks ??= indexBackticks(text, pos);
			const ends = backticks.get(pos - start);
			while (ends?.length && ends.at(-1)! <= pos) {
				ends.pop();
			}
			const end = ends?.at(-1);
			if (end && !crossesBlock(start, end)) {
				skipInline(end);
				ranges.push(lsp.Range.create(document.positionAt(start), document.positionAt(pos)));
			}
			continue;
		}
		if (ch === '<') {
			while (autoLinkIndex < autoLinks.length && autoLinks[autoLinkIndex].start < start) {
				++autoLinkIndex;
			}
			if (autoLinks[autoLinkIndex]?.start === start) {
				skipInline(autoLinks[autoLinkIndex++].end);
				continue;
			}
			if (htmlIndex === html.length) {
				continue;
			}
			const position = document.positionAt(start);
			while (htmlIndex < html.length && html[htmlIndex].map[1] <= position.line) {
				++htmlIndex;
			}
			const tag = html[htmlIndex];
			if (!tag || position.line < tag.map[0]) {
				continue;
			}
			const tagEnd = matchInlineHtml(document, text, start, position.line, tag);
			if (tagEnd === undefined) {
				continue;
			}
			++htmlIndex;
			skipInline(tagEnd);
			if (tag.lines[0].startsWith('<!--')) {
				ranges.push(lsp.Range.create(position, document.positionAt(pos)));
			}
			continue;
		}
		if (ch === '[') {
			const image = text[start - 1] === '!' && !isEscaped(text, start - 1);
			const label = { start: image ? start - 1 : start, image, parent: stack.at(-1), close: -1, alternativeOf: pendingReference };
			pendingReference = undefined;
			labels.push(label);
			stack.push(label);
			lastBracket = start;
			continue;
		}

		const label = stack.pop()!;
		if (label.alternativeOf && !label.alternativeOf.referenceEnd) {
			label.alternativeOf.invalidated = true;
		}
		const open = label.start + (label.image ? 1 : 0);
		if (text[pos] === '(') {
			const target = scanTarget(text, pos);
			if (target && !crossesBlock(pos, target.end)) {
				label.close = start;
				label.target = target;
				resolveLabel(label, hasDefinition);
				if (!label.invalidated) {
					pos = target.end;
				}
				continue;
			}
			// An interrupted destination can still leave a defined shortcut before the '('.
			label.requiresDefinition = true;
		} else if (!label.image && !label.alternativeOf && text[open - 1] === ']') {
			continue;
		} else if (text[pos] === '[') {
			const collapsed = text[pos + 1] === ']';
			const end = collapsed ? pos + 2 : scanDelimited(text, pos);
			if (end !== -1 && (collapsed || !crossesBlock(pos, end))) {
				label.referenceEnd = end;
				const ref = collapsed ? undefined : readReference(text, pos + 1, end - 1);
				if (ref && (label.image || label.alternativeOf || start > open + 1 || hasDefinition(ref.text))) {
					label.reference = ref;
				}
				// Scan ambiguous labels in source order, even if the tentative key is defined.
				if (text[end] === '(' || text[end] === '[' || label.alternativeOf || (!label.image && open !== lastBracket)
					|| (ref && /[`<]/.test(ref.text))) {
					pendingReference = label;
				} else {
					pos = end;
				}
			}
		}
		if (label.containsLink && !(label.reference && hasDefinition(label.reference.text))) {
			invalidateEnclosingLinks(label);
		}
		if (!label.reference) {
			if (open !== lastBracket || /(?<!\\)[\[\]]/.test(text.slice(open + 1, start))) {
				continue;
			}
			const shortcut = readReference(text, open + 1, start);
			if (!shortcut) {
				continue;
			}
			// Avoid treating callouts and multiline prose as missing references.
			if (!label.referenceEnd && (text[open + 1] === '!' || shortcut.text.includes('\n')) && !hasDefinition(shortcut.text)) {
				continue;
			}
			label.reference = shortcut;
		}
		if (headingLines.size) {
			label.inHeading = headingLines.has(document.positionAt(open).line);
		}
		label.close = start;
		resolveLabel(label, hasDefinition);
	}
	return { labels, autoLinks, noLinkRanges: blocks.concatInline(ranges), ...definitions };
}
