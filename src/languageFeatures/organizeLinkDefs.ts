/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { HrefKind, MdLinkDefinition, MdLinkKind } from '../types/documentLink.js';
import { getLine, ITextDocument } from '../types/textDocument.js';
import { maxLspUInt } from '../util/number.js';
import { isEmptyOrWhitespace } from '../util/string.js';
import { MdLinkProvider } from './documentLinks.js';

export class MdOrganizeLinkDefinitionProvider {

	readonly #linkProvider: MdLinkProvider;

	constructor(linkProvider: MdLinkProvider) {
		this.#linkProvider = linkProvider;
	}

	async getOrganizeLinkDefinitionEdits(doc: ITextDocument, options: { readonly removeUnused?: boolean }, token: lsp.CancellationToken): Promise<lsp.TextEdit[]> {
		const { allLinks, definitions: byLabel } = await this.#linkProvider.getLinks(doc);
		if (token.isCancellationRequested) {
			return [];
		}

		let definitions: MdLinkDefinition[] = [];
		const fixed = new Set<MdLinkDefinition>();
		const used = options.removeUnused ? new Set<MdLinkDefinition>() : undefined;
		for (const link of allLinks) {
			if (link.kind === MdLinkKind.Definition) {
				// Keep the entire group in place: moving just the first definition
				// past a quoted duplicate would change which destination wins.
				const { start, end } = link.source.range;
				if (link.href.kind === HrefKind.Unresolved || link.container || (link.isInParagraph && (options.removeUnused || start.line !== end.line))) {
					fixed.add(byLabel.lookup(link.ref.text)!);
					continue;
				}
				definitions.push(link);
			} else if (used && link.href.kind === HrefKind.Reference) {
				const target = byLabel.lookup(link.href.ref);
				if (target) {
					used.add(target);
				}
			}
		}
		if (fixed.size) {
			definitions = definitions.filter(def => !fixed.has(byLabel.lookup(def.ref.text)!));
		}
		if (!definitions.length) {
			return [];
		}

		const existingDefBlockRange = getExistingDefinitionBlock(doc, definitions);
		const edits: lsp.TextEdit[] = [];
		const kept: { definition: MdLinkDefinition; sortKey: string }[] = [];
		for (const definition of definitions) {
			// Equivalent labels resolve to the same first definition. A stable sort on
			// its spelling keeps that destination first, even in sort-only mode.
			const first = byLabel.lookup(definition.ref.text)!;
			if (!used || used.has(first)) {
				kept.push({ definition, sortKey: first.ref.text.trim() });
			}

			// Delete adjacent inline definitions together, leaving one newline per group.
			const { start, end } = definition.source.range;
			if (!existingDefBlockRange || start.line < existingDefBlockRange.startLine) {
				const previous = edits.at(-1);
				if (previous && previous.range.end.line + 1 === start.line) {
					previous.range.end = end;
				} else {
					edits.push(lsp.TextEdit.del(lsp.Range.create(start, end)));
				}
			}
		}

		kept.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
		if (!edits.length && kept.length === definitions.length && kept.every(({ definition }, i) => definition === definitions[i])) {
			return [];
		}

		// Emit labels at the top level. Indentation on continuation lines can be
		// significant, for example when a title contains a line starting with '#'.
		const defBlock = kept
			.map(({ definition }) => doc.getText(definition.source.range).trimStart())
			.join('\n');

		if (existingDefBlockRange) {
			// We still may need to insert a newline
			const hasLeadingWhiteSpace = existingDefBlockRange.startLine <= 0
				|| isEmptyOrWhitespace(getLine(doc, existingDefBlockRange.startLine - 1));

			edits.push({
				newText: (hasLeadingWhiteSpace || !defBlock ? '' : '\n') + defBlock,
				range: lsp.Range.create(existingDefBlockRange.startLine, 0, existingDefBlockRange.endLine, getLine(doc, existingDefBlockRange.endLine).length)
			});
		} else if (defBlock) {
			const line = this.#getLastNonWhitespaceLine(doc, definitions);
			edits.push({
				newText: (line === doc.lineCount - 1 ? '\n\n' : '\n') + defBlock,
				range: lsp.Range.create(line + 1, 0, doc.lineCount, 0),
			});
		}

		return edits;
	}

	#getLastNonWhitespaceLine(doc: ITextDocument, orderedDefinitions: readonly MdLinkDefinition[]): number {
		const lastDef = orderedDefinitions[orderedDefinitions.length - 1];
		const textAfter = doc.getText(lsp.Range.create(lastDef.source.range.end.line + 1, 0, maxLspUInt, 0));
		const lines = textAfter.split(/\r\n|\n/g);
		for (let i = lines.length - 1; i >= 0; --i) {
			if (!isEmptyOrWhitespace(lines[i])) {
				return lastDef.source.range.end.line + 1 + i;
			}
		}

		return lastDef.source.range.end.line;
	}
}

export function getExistingDefinitionBlock(doc: ITextDocument, orderedDefinitions: readonly MdLinkDefinition[]): { startLine: number, endLine: number } | undefined {
	if (!orderedDefinitions.length) {
		return undefined;
	}

	const lastDef = orderedDefinitions[orderedDefinitions.length - 1];

	const textAfter = doc.getText(lsp.Range.create(lastDef.source.range.end.line + 1, 0, maxLspUInt, 0));
	if (isEmptyOrWhitespace(textAfter)) {
		let prevDef = lastDef;
		for (let i = orderedDefinitions.length - 2; i >= 0; --i) {
			const def = orderedDefinitions[i];
			if (def.source.range.end.line < prevDef.source.range.start.line - 1) {
				break;
			}
			prevDef = def;
		}
		return {
			startLine: prevDef.source.range.start.line,
			endLine: lastDef.source.range.end.line
		};
	}

	return undefined;
}
