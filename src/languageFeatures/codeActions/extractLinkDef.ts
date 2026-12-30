/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as l10n from '@vscode/l10n';
import * as lsp from 'vscode-languageserver-protocol';
import { ExternalHref, HrefKind, InternalHref, LinkDefinitionSet, MdAutoLink, MdInlineLink, MdLink, MdLinkDefinition, MdLinkKind } from '../../types/documentLink.js';
import { comparePosition, isBefore, translatePosition } from '../../types/position.js';
import { getDocUri, getLine, ITextDocument } from '../../types/textDocument.js';
import { WorkspaceEditBuilder } from '../../util/editBuilder.js';
import { isSameResource } from '../../util/path.js';
import { MdDocumentLinksInfo, MdLinkProvider } from '../documentLinks.js';
import { getExistingDefinitionBlock } from '../organizeLinkDefs.js';
import { codeActionKindContains } from './util.js';

export class MdExtractLinkDefinitionCodeActionProvider {

	public static readonly genericTitle = l10n.t('Extract to link definition');

	static #kind = lsp.CodeActionKind.RefactorExtract + '.linkDefinition';

	public static readonly notOnLinkAction: lsp.CodeAction = {
		title: this.genericTitle,
		kind: this.#kind,
		disabled: {
			reason: l10n.t('Not on link'),
		}
	};

	public static readonly alreadyRefLinkAction: lsp.CodeAction = {
		title: this.genericTitle,
		kind: this.#kind,
		disabled: {
			reason: l10n.t('Link is already a reference'),
		}
	};

	readonly #linkProvider: MdLinkProvider;

	constructor(linkProvider: MdLinkProvider) {
		this.#linkProvider = linkProvider;
	}

	async getActions(doc: ITextDocument, range: lsp.Range, context: lsp.CodeActionContext, token: lsp.CancellationToken): Promise<lsp.CodeAction[]> {
		if (!this.#isEnabled(context)) {
			return [];
		}

		const linkInfo = await this.#linkProvider.getLinks(doc);
		if (token.isCancellationRequested) {
			return [];
		}

		if (inHtmlAttribute(doc, linkInfo.nestedAttributes, range.start, range.end)) {
			return [MdExtractLinkDefinitionCodeActionProvider.notOnLinkAction];
		}

		const linksInRange = linkInfo.links.filter(link => link.kind !== MdLinkKind.Definition && !link.source.htmlAttribute
			&& !isBefore(link.source.range.end, range.start) && !isBefore(range.end, link.source.range.start)
			&& !inHtmlAttribute(doc, linkInfo.nestedAttributes, link.source.hrefRange.start));
		if (!linksInRange.length) {
			return [MdExtractLinkDefinitionCodeActionProvider.notOnLinkAction];
		}

		// Sort by range start to get most specific link
		linksInRange.sort((a, b) => comparePosition(b.source.range.start, a.source.range.start));

		// Even though multiple links may be in the selection, we only generate an action for the first link we find.
		// Creating actions for every link is overwhelming when users select all in a file
		const targetLink = linksInRange.find(canExtract);
		if (!targetLink) {
			return [MdExtractLinkDefinitionCodeActionProvider.alreadyRefLinkAction];
		}

		return [this.#getExtractLinkAction(doc, linkInfo, targetLink)];
	}

	#isEnabled(context: lsp.CodeActionContext): boolean {
		if (typeof context.only === 'undefined') {
			return true;
		}

		return context.only.some(kind => codeActionKindContains(lsp.CodeActionKind.Refactor, kind));
	}

	#getExtractLinkAction(doc: ITextDocument, linkInfo: MdDocumentLinksInfo, targetLink: MdInlineLink<InternalHref | ExternalHref> | MdAutoLink): lsp.CodeAction {
		const builder = new WorkspaceEditBuilder();
		const resource = getDocUri(doc);
		const placeholder = this.#getPlaceholder(linkInfo.definitions);

		// Rewrite all inline occurrences of the link
		const definitions: MdLinkDefinition[] = [];
		for (const link of linkInfo.links) {
			if (link.kind === MdLinkKind.Definition) {
				definitions.push(link);
			} else if (canExtract(link) && this.#matchesHref(targetLink.href, link) && !inHtmlAttribute(doc, linkInfo.nestedAttributes, link.source.hrefRange.start)) {
				const targetRange = link.kind === MdLinkKind.AutoLink ? link.source.range : link.source.targetRange;
				builder.replace(resource, targetRange, `[${placeholder}]`);
			}
		}

		const definitionText = getLinkTargetText(doc, targetLink).trim();
		const defEdit = createAddDefinitionEdit(doc, definitions, [`[${placeholder}]: ${definitionText}`]);
		builder.insert(resource, defEdit.range.start, defEdit.newText);

		const renamePosition = translatePosition(targetLink.source.targetRange.start, { characterDelta: 1 });
		return {
			title: MdExtractLinkDefinitionCodeActionProvider.genericTitle,
			kind: MdExtractLinkDefinitionCodeActionProvider.#kind,
			edit: builder.getEdit(),
			command: {
				command: 'vscodeMarkdownLanguageservice.rename',
				title: 'Rename',
				arguments: [getDocUri(doc), renamePosition],
			}
		};
	}

	#getPlaceholder(definitions: LinkDefinitionSet): string {
		const base = 'def';
		for (let i = 1; ; ++i) {
			const name = i === 1 ? base : `${base}${i}`;
			if (typeof definitions.lookup(name) === 'undefined') {
				return name;
			}
		}
	}

	#matchesHref(href: InternalHref | ExternalHref, link: MdLink): boolean {
		if (link.href.kind === HrefKind.External && href.kind === HrefKind.External) {
			return isSameResource(link.href.uri, href.uri);
		}

		if (link.href.kind === HrefKind.Internal && href.kind === HrefKind.Internal) {
			return isSameResource(link.href.path, href.path) && link.href.fragment === href.fragment;
		}

		return false;
	}
}

export function createAddDefinitionEdit(doc: ITextDocument, existingDefinitions: readonly MdLinkDefinition[], newDefs: readonly string[]): lsp.TextEdit {
	const defBlock = getExistingDefinitionBlock(doc, existingDefinitions);
	const newDefText = newDefs.join('\n');

	if (!defBlock) {
		return lsp.TextEdit.insert({ line: doc.lineCount, character: 0 }, '\n\n' + newDefText);
	} else {
		const line = getLine(doc, defBlock.endLine);
		return lsp.TextEdit.insert({ line: defBlock.endLine, character: line.length }, '\n' + newDefText);
	}
}

function inHtmlAttribute(doc: ITextDocument, offsets: readonly number[], start: lsp.Position, end = start): boolean {
	if (!offsets.length) {
		return false;
	}
	const from = doc.offsetAt(start);
	let low = 0;
	let high = offsets.length / 2;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (offsets[2 * mid + 1] < from) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}
	return low < offsets.length / 2 && offsets[2 * low] <= from && doc.offsetAt(end) <= offsets[2 * low + 1];
}

function canExtract(link: MdLink): link is MdInlineLink<InternalHref | ExternalHref> | MdAutoLink {
	return link.kind !== MdLinkKind.Definition && !link.source.htmlAttribute && link.href.kind !== HrefKind.Reference;
}

function getLinkTargetText(doc: ITextDocument, link: MdInlineLink | MdAutoLink) {
	const afterHrefRange = link.kind === MdLinkKind.AutoLink
		? link.source.targetRange
		: lsp.Range.create(
			translatePosition(link.source.targetRange.start, { characterDelta: 1 }),
			translatePosition(link.source.targetRange.end, { characterDelta: -1 }));
	return doc.getText(afterHrefRange);
}
