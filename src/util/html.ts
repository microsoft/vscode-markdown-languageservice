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
const htmlAttributePattern = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/dg;

export function getHtmlAttributeValueRange(document: ITextDocument, node: HTMLElement, name: string): Range | undefined {
	for (const match of node.rawAttrs.matchAll(htmlAttributePattern)) {
		if (match[1] !== name) {
			continue;
		}

		const value = match.indices?.[2] ?? match.indices?.[3] ?? match.indices?.[4];
		if (value && node.rawAttrs.slice(...value) === node.rawAttributes[name]) {
			// node-html-parser omits '<', the tag name and one whitespace character from rawAttrs.
			const offset = node.range[0] + node.rawTagName.length + 2;
			return Range.create(document.positionAt(offset + value[0]), document.positionAt(offset + value[1]));
		}
	}
	return undefined;
}
