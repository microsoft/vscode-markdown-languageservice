/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { HTMLElement } from 'node-html-parser';

/**
 * Map of html tags to attributes that contain links.
 */
export const htmlTagPathAttrs = new Map([
	['IMG', ['src']],
	['VIDEO', ['src', 'placeholder']],
	['SOURCE', ['src']],
	['A', ['href']],
]);

export function* getHtmlLinkAttributes(node: HTMLElement) {
	const names = htmlTagPathAttrs.get(node.tagName);
	if (!names) {
		return;
	}

	// Scan complete attributes, including non-link values that may contain text like src="...".
	const attributes = /([^\s=/"'<>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"']+))?/g;
	// rawAttrs omits '<', the tag name and the first separator.
	const attributesStart = node.range[0] + node.rawTagName.length + 2;
	const seen = new Set<string>();
	for (const match of node.rawAttrs.matchAll(attributes)) {
		const name = match[1].toLowerCase();
		const value = match[2];
		if (!names.includes(name) || !value || seen.has(name)) {
			continue;
		}
		const quoted = value.startsWith('"') || value.startsWith('\'');
		const raw = quoted ? value.slice(1, -1) : value;
		if (!raw || raw !== node.rawAttributes[match[1]]) {
			continue;
		}
		seen.add(name);
		if (quoted) {
			const start = attributesStart + match.index + match[0].length - value.length + 1;
			yield { start, raw, href: raw.includes('&') ? node.attributes[match[1]] : raw };
		}
	}
}

/** Find the source spelling of a decoded '#', skipping hashes inside other numeric references. */
export function findHtmlFragmentSeparator(raw: string) {
	const pattern = /&#(\d+|[xX][\da-fA-F]+);?|&num;|#/g;
	let match;
	while ((match = pattern.exec(raw))) {
		// Prefixing with zero handles both decimal (35) and hexadecimal (x23) references.
		if (!match[1] || Number('0' + match[1]) === '#'.charCodeAt(0)) {
			return { index: match.index, text: match[0] };
		}
	}
	return undefined;
}
