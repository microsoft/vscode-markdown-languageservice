/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { MdTableOfContentsProvider, TableOfContents, TocEntry } from '../tableOfContents.js';
import { getReferenceLabelMatches, HrefKind, MdLink, MdLinkKind } from '../types/documentLink.js';
import { areRangesEqual, modifyRange, rangeContains } from '../types/range.js';
import { getDocUri, ITextDocument } from '../types/textDocument.js';
import { isSameResource, parseLocationInfoFromFragment } from '../util/path.js';
import { URI } from '../util/vscodeUri.js';
import { createTargetMatcher, IWorkspace, statLinkToMarkdownFile, tryAppendMarkdownFileExtension } from '../workspace.js';
import { MdWorkspaceInfoCache } from '../workspaceCache.js';
import { getLinkAtPosition } from './documentLinks.js';

export class MdDocumentHighlightProvider {

	readonly #configuration: LsConfiguration;
	readonly #workspace: IWorkspace;
	readonly #tocProvider: MdTableOfContentsProvider;
	readonly #linkCache: MdWorkspaceInfoCache<readonly MdLink[]>;

	constructor(
		configuration: LsConfiguration,
		workspace: IWorkspace,
		tocProvider: MdTableOfContentsProvider,
		linkCache: MdWorkspaceInfoCache<readonly MdLink[]>,
	) {
		this.#configuration = configuration;
		this.#workspace = workspace;
		this.#tocProvider = tocProvider;
		this.#linkCache = linkCache;
	}

	public async getDocumentHighlights(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<lsp.DocumentHighlight[]> {
		const [links] = await this.#linkCache.getForDocs([document]);
		if (token.isCancellationRequested) {
			return [];
		}

		const link = await getLinkAtPosition(document, links, position, this.#tocProvider);
		if (link) {
			if (link.href.kind === HrefKind.Reference || (link.kind === MdLinkKind.Definition && rangeContains(link.ref.range, position))) {
				return Array.from(getReferenceLabelMatches(links, link), ({ link, range }) => ({
					range,
					kind: link.kind === MdLinkKind.Definition ? lsp.DocumentHighlightKind.Write : lsp.DocumentHighlightKind.Read,
				}));
			}
			if (link.href.kind === HrefKind.External) {
				return [...this.#getHighlightsForExternalLink(link.href.uri, links)];
			}
			if (link.href.kind === HrefKind.Internal) {
				const { path, fragment } = link.href;
				const local = getDocUri(document);
				const resource = isSameResource(path, local) ? local : await statLinkToMarkdownFile(this.#configuration, this.#workspace, path);
				const target = resource ?? tryAppendMarkdownFileExtension(this.#configuration, path) ?? path;
				if (!link.source.hrefFragmentRange || !rangeContains(link.source.hrefFragmentRange, position)) {
					const matches = createTargetMatcher(this.#configuration, this.#workspace, target);
					const highlights: lsp.DocumentHighlight[] = [];
					for (const candidate of links) {
						if (candidate.href.kind === HrefKind.Internal && await matches(candidate.href.path)) {
							highlights.push({ range: candidate.source.hrefPathRange, kind: lsp.DocumentHighlightKind.Read });
						}
					}
					return token.isCancellationRequested ? [] : highlights;
				}
				const location = parseLocationInfoFromFragment(fragment);
				const toc = resource && fragment && !location ? await this.#tocProvider.getForLink(resource, token) : undefined;
				const anchor = toc?.lookByLink({ fragment, isAngleBracketLink: link.source.isAngleBracketLink });
				return this.#getAnchorHighlights(document, links, { target, toc, anchor, fragment, location }, token);
			}
		}

		const toc = await this.#tocProvider.getForDocument(document, { includeHtmlIds: true });
		const anchor = toc.lookupByPosition(position);
		if (!anchor || token.isCancellationRequested) {
			return [];
		}
		const targets = await this.#tocProvider.getForContainingDoc(document, token, { includeHtmlIds: true }, toc);
		return this.#getAnchorHighlights(document, links, { target: getDocUri(document), toc: targets, anchor }, token);
	}

	async #getAnchorHighlights(document: ITextDocument, links: readonly MdLink[], selection: {
		target: URI;
		toc: TableOfContents | undefined;
		anchor: TocEntry | undefined;
		fragment?: string;
		location?: lsp.Range;
	}, token: lsp.CancellationToken) {
		const { target, toc, anchor, fragment, location } = selection;
		const highlights: lsp.DocumentHighlight[] = [];
		if (anchor && anchor.declarationLocation.uri === getDocUri(document).toString()) {
			highlights.push({ range: anchor.declarationLocation.range, kind: lsp.DocumentHighlightKind.Write });
		}

		const matches = createTargetMatcher(this.#configuration, this.#workspace, target);
		for (const link of links) {
			if (link.href.kind !== HrefKind.Internal || !link.source.hrefFragmentRange) {
				continue;
			}
			const candidate = toc?.lookByLink({ fragment: link.href.fragment, isAngleBracketLink: link.source.isAngleBracketLink });
			if (candidate !== anchor) {
				continue;
			}
			if (!anchor && link.href.fragment !== fragment) {
				if (location) {
					const other = parseLocationInfoFromFragment(link.href.fragment);
					if (!other || !areRangesEqual(location, other)) {
						continue;
					}
				} else if (toc || link.href.fragment.toLowerCase() !== fragment?.toLowerCase()) {
					// Only match unresolved fragments case-insensitively for unavailable files.
					continue;
				}
			}
			if (await matches(link.href.path)) {
				highlights.push({
					range: modifyRange(link.source.hrefFragmentRange, link.source.hrefPathRange.end),
					kind: lsp.DocumentHighlightKind.Read,
				});
			}
		}
		return token.isCancellationRequested ? [] : highlights;
	}

	*#getHighlightsForExternalLink(uri: URI, links: readonly MdLink[]): Iterable<lsp.DocumentHighlight> {
		for (const link of links) {
			if (link.href.kind === HrefKind.External && isSameResource(link.href.uri, uri)) {
				yield {
					range: link.source.hrefPathRange,
					kind: lsp.DocumentHighlightKind.Read,
				};
			}
		}
	}
}
