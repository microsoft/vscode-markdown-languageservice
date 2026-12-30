/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { HTMLElement } from 'node-html-parser';
import { Range } from 'vscode-languageserver-protocol';
import type { ITextDocument } from '../types/textDocument.js';

/**
 * Map of html tags to attributes that contain links.
 */
export const htmlTagPathAttrs = new Map([
	['IMG', ['src']],
	['VIDEO', ['src', 'placeholder']],
	['SOURCE', ['src']],
	['A', ['href']],
]);

// Consume whole attributes so that names inside quoted values are never matched.
const htmlAttributePattern = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/dg;

function* getHtmlAttributes(node: HTMLElement) {
	// node-html-parser omits '<', the tag name and one whitespace character from rawAttrs.
	const offset = node.range[0] + node.rawTagName.length + 2;
	for (const match of node.rawAttrs.matchAll(htmlAttributePattern)) {
		const value = match.indices?.[2] ?? match.indices?.[3] ?? match.indices?.[4];
		if (!value) {
			continue;
		}
		const name = match[1];
		const raw = node.rawAttrs.slice(...value);
		yield { name, raw, start: offset + value[0], quoted: match[4] === undefined, effective: raw === node.rawAttributes[name] };
	}
}

export function getHtmlAttributeValueRange(document: ITextDocument, node: HTMLElement, name: string): Range | undefined {
	for (const attr of getHtmlAttributes(node)) {
		if (attr.name === name && attr.effective) {
			return Range.create(document.positionAt(attr.start), document.positionAt(attr.start + attr.raw.length));
		}
	}
	return undefined;
}

export function* getHtmlLinkAttributes(node: HTMLElement, includeOtherAttributes: boolean) {
	const names = htmlTagPathAttrs.get(node.tagName);
	if (!node.rawAttrs || (!names && !includeOtherAttributes)) {
		return;
	}

	const seen = new Set<string>();
	for (const { name, raw, start, quoted, effective } of getHtmlAttributes(node)) {
		const key = name.toLowerCase();
		if (!raw) {
			continue;
		}
		// Discarded duplicates still occupy source ranges that extraction must protect.
		if (!effective || !names?.includes(key) || seen.has(key)) {
			if (includeOtherAttributes) {
				yield { start, raw, href: undefined };
			}
			continue;
		}
		seen.add(key);
		// Only quoted values are navigable, but both forms can contain Markdown syntax.
		const href = !quoted ? undefined : raw.includes('&') ? node.attributes[name] : raw;
		yield { start, raw, href };
	}
}

/** Find the source spelling of a decoded '#', skipping hashes inside other numeric references. */
export function findHtmlFragmentSeparator(raw: string) {
	for (const match of raw.matchAll(/&#(\d+|[xX][\da-fA-F]+);?|&num;|#/g)) {
		// Prefixing with zero handles both decimal (35) and hexadecimal (x23) references.
		if (!match[1] || Number('0' + match[1]) === '#'.charCodeAt(0)) {
			return { index: match.index, text: match[0] };
		}
	}
	return undefined;
}
