/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { Token } from '../parser.js';
import { MdLinkDefinition, ReferenceLinkMap } from '../types/documentLink.js';
import { translatePosition } from '../types/position.js';
import { getLine, ITextDocument } from '../types/textDocument.js';
import { NoLinkRanges } from './noLinkRanges.js';
import { isEmptyOrWhitespace, r } from './string.js';

export interface ScannedDefinition {
	readonly isInParagraph: boolean;
	readonly container: MdLinkDefinition['container'];
	readonly ref: MdLinkDefinition['ref'];
	readonly range: lsp.Range;
	readonly isAngleBracketLink: boolean;
	readonly linkText: string;
	readonly hrefRange: lsp.Range;
	readonly titleRange: lsp.Range | undefined;
}

const angleBracketLinkRe = /^<(.*)>$/;

/**
 * Used to strip brackets from the markdown link
 *
 * <http://example.com> will be transformed to http://example.com
*/
function stripAngleBrackets(link: string) {
	return link.replace(angleBracketLinkRe, '$1');
}

// Scan labels independently so a rejected destination cannot consume the next line's label.
const referenceLabel = r`(?!\^)(?:\\[^\r\n]|[^\[\]\\\r\n])+`;
const definitionLabelPattern = new RegExp(r`^((?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))*)\[(${referenceLabel})\]:`, 'gm');
const completeLabelPattern = new RegExp(r`^${referenceLabel}$`);

export function isValidReferenceLabel(label: string): boolean {
	// CommonMark counts Unicode code points, not UTF-16 code units.
	return /^.{1,999}$/su.test(label) && !isEmptyOrWhitespace(label) && !label.includes('\0') && completeLabelPattern.test(label);
}

function quoteDepth(prefix: string): number {
	return prefix.replace(/[^>]/g, '').length;
}

function getDefinitionTitleRange(document: ITextDocument, text: string, destinationEnd: number, blockStarts: ReadonlySet<number>, depth: number): lsp.Range | undefined {
	const titlePattern = /(?:[\t ]*\r?\n[\t >]*|[\t ]+)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))(?=[\t ]*$)/msy;
	titlePattern.lastIndex = destinationEnd;
	const match = titlePattern.exec(text);
	if (!match) {
		return undefined;
	}

	// A blank line or a new Markdown block interrupts a title, even if a closing quote follows.
	const end = document.positionAt(titlePattern.lastIndex);
	for (let line = document.positionAt(destinationEnd).line + 1; line <= end.line; ++line) {
		const content = getLine(document, line);
		const prefix = /^[\t >]*/.exec(content)![0];
		// Inside the title an extra '>' can be literal text. A new quote block
		// would have its own token, even if it started at a deeper nesting level.
		const markers = quoteDepth(prefix);
		if (blockStarts.has(line) || markers < depth || (markers === depth && prefix.length === content.length)) {
			return undefined;
		}
	}
	return lsp.Range.create(document.positionAt(titlePattern.lastIndex - match[1].length), end);
}

export function scanLinkDefinitions(document: ITextDocument, tokens: readonly Token[], codeRanges: NoLinkRanges, blockStarts: ReadonlySet<number>) {
	const text = document.getText();
	let definitions: ScannedDefinition[] = [];
	let blocks: ReferenceLinkMap<boolean> | undefined;
	const hasDefinition = (ref: string) => blocks?.has(ref) ?? false;
	const excluded: lsp.Range[] = [];
	if (!text.includes(']:')) {
		return { definitions, excluded, hasDefinition };
	}
	const paragraphLabels: { text: string; range: lsp.Range }[] = [];
	const renderedBlocks: { start: number; end: number; type: string }[] = [];
	for (const token of tokens) {
		if (token.map && (token.type === 'paragraph_open' || token.type === 'heading_open' || token.type === 'tr_open')) {
			renderedBlocks.push({ start: token.map[0], end: token.map[1], type: token.type });
		}
	}
	let block = 0;
	// As in inline destinations, Unicode spaces inside a URL are not title separators.
	// eslint-disable-next-line no-control-regex
	const destinationPattern = /[\t \u00a0]*(?:\r?\n([\t >\u00a0]*))?([^\x00-\x20\x7f<][^\x00-\x20\x7f]*|<(?:\\[^\r\n]|[^<>\\\r\n])*>)/y;
	let lastDefinitionLine = -1;
	for (const label of text.matchAll(definitionLabelPattern)) {
		const linkStart = document.positionAt(label.index);
		if (linkStart.line <= lastDefinitionLine || codeRanges.contains(linkStart)) {
			continue;
		}
		while (block < renderedBlocks.length && renderedBlocks[block].end <= linkStart.line) {
			++block;
		}
		const rendered = renderedBlocks[block];
		const [, prefix, reference] = label;
		const listMarker = /[^ \t>]/.test(prefix);
		const isInParagraph = !!rendered && rendered.start <= linkStart.line;
		if (isInParagraph) {
			if (rendered.type !== 'paragraph_open') {
				continue;
			}
			if (!listMarker) {
				paragraphLabels.push({ text: reference, range: lsp.Range.create(linkStart, document.positionAt(label.index + label[0].length - 1)) });
			}
		}

		destinationPattern.lastIndex = label.index + label[0].length;
		const destination = destinationPattern.exec(text);
		if (!destination) {
			continue;
		}

		const destinationEnd = destinationPattern.lastIndex;
		const [, continuation, rawLinkText] = destination;
		const depth = quoteDepth(prefix);
		const isAngleBracketLink = angleBracketLinkRe.test(rawLinkText);
		const linkText = stripAngleBrackets(rawLinkText);
		const hrefStart = document.positionAt(destinationEnd - rawLinkText.length + (isAngleBracketLink ? 1 : 0));
		const hrefEnd = translatePosition(hrefStart, { characterDelta: linkText.length });
		const hrefRange = { start: hrefStart, end: hrefEnd };

		if (continuation !== undefined && (quoteDepth(continuation) !== depth || blockStarts.has(hrefStart.line))) {
			continue;
		}
		const titleRange = getDefinitionTitleRange(document, text, destinationEnd, blockStarts, depth);
		if (!titleRange && getLine(document, hrefEnd.line).slice(hrefEnd.character + (isAngleBracketLink ? 1 : 0)).trim()) {
			continue;
		}
		// A list item parsed as prose can start with a shortcut followed by a colon (vscode#162691).
		if (listMarker && isInParagraph) {
			continue;
		}
		lastDefinitionLine = titleRange?.end.line ?? hrefEnd.line;
		const linkEnd = lsp.Position.create(lastDefinitionLine, getLine(document, lastDefinitionLine).length);
		const range = lsp.Range.create(linkStart, linkEnd);
		if (!isInParagraph) {
			// A block definition matches references even when its destination needs a workspace folder.
			blocks ??= new ReferenceLinkMap();
			blocks.set(reference, true);
			excluded.push(range);
		}

		const refStart = translatePosition(linkStart, { characterDelta: label[0].indexOf('[') + 1 });
		const refRange: lsp.Range = { start: refStart, end: translatePosition(refStart, { characterDelta: reference.length }) };
		definitions.push({
			isInParagraph,
			container: listMarker ? 'list' : depth ? 'blockquote' : undefined,
			ref: { text: reference, range: refRange },
			range, isAngleBracketLink, linkText, hrefRange, titleRange,
		});
	}

	// Keep loose and incomplete labels out of diagnostics, unless the label
	// itself references a real definition. The rest of the paragraph is prose.
	if (paragraphLabels.length) {
		for (const label of paragraphLabels) {
			if (!hasDefinition(label.text)) {
				excluded.push(label.range);
			}
		}
		definitions = definitions.filter(def => !def.isInParagraph || !hasDefinition(def.ref.text));
	}
	return { definitions, excluded, hasDefinition };
}
