/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { MdTableOfContentsProvider, TableOfContents, TocEntry } from '../tableOfContents.js';
import { getReferenceLabelMatches, HrefKind, InternalHref, MdLink, MdLinkKind } from '../types/documentLink.js';
import { modifyRange, rangeContains } from '../types/range.js';
import { getDocUri, ITextDocument } from '../types/textDocument.js';
import { isSameResource, looksLikePathToResource } from '../util/path.js';
import { URI } from '../util/vscodeUri.js';
import { tryAppendMarkdownFileExtension } from '../workspace.js';
import { MdWorkspaceInfoCache } from '../workspaceCache.js';
import { getLinkAtPosition } from './documentLinks.js';

export class MdDocumentHighlightProvider {

	readonly #configuration: LsConfiguration;
	readonly #tocProvider: MdTableOfContentsProvider;
	readonly #linkCache: MdWorkspaceInfoCache<readonly MdLink[]>;

	constructor(
		configuration: LsConfiguration,
		tocProvider: MdTableOfContentsProvider,
		linkCache: MdWorkspaceInfoCache<readonly MdLink[]>,
	) {
		this.#configuration = configuration;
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
			if (link.href.kind === HrefKind.Internal && (!link.source.hrefFragmentRange || !rangeContains(link.source.hrefFragmentRange, position))) {
				return [...this.#getHighlightsForLinkPath(link.href.path, links)];
			}
		}

		const toc = await this.#tocProvider.getForDocument(document, { includeHtmlIds: true });
		if (token.isCancellationRequested) {
			return [];
		}

		if (link?.href.kind === HrefKind.Internal) {
			const target = tryAppendMarkdownFileExtension(this.#configuration, link.href.path);
			const targetToc = target && !isSameResource(target, getDocUri(document))
				? await this.#tocProvider.get(target, { includeHtmlIds: true })
				: toc;
			return [...this.#getHighlightsForLinkFragment(document, link.href, link.source.isAngleBracketLink, links, targetToc ?? toc)];
		}

		const header = toc.lookupByPosition(position);
		return header ? [...this.#getHighlightsForHeader(document, header, links, toc)] : [];
	}

	*#getHighlightsForHeader(document: ITextDocument, header: TocEntry, links: readonly MdLink[], toc: TableOfContents): Iterable<lsp.DocumentHighlight> {
		yield { range: header.declarationLocation.range, kind: lsp.DocumentHighlightKind.Write };

		const docUri = getDocUri(document);
		for (const link of links) {
			if (link.href.kind === HrefKind.Internal
				&& link.source.hrefFragmentRange
				&& isSameResource(link.href.path, docUri)
				&& toc.lookByLink({ fragment: link.href.fragment, isAngleBracketLink: link.source.isAngleBracketLink }) === header
			) {
				yield {
					range: modifyRange(link.source.hrefFragmentRange, link.source.hrefPathRange.end),
					kind: lsp.DocumentHighlightKind.Read,
				};
			}
		}
	}

	*#getHighlightsForLinkFragment(document: ITextDocument, href: InternalHref, isAngleBracketLink: boolean, links: readonly MdLink[], toc: TableOfContents): Iterable<lsp.DocumentHighlight> {
		const targetDoc = tryAppendMarkdownFileExtension(this.#configuration, href.path);
		if (!targetDoc) {
			return;
		}

		const slug = toc.getLinkSlug(href.fragment, isAngleBracketLink);

		if (isSameResource(targetDoc, getDocUri(document))) {
			const header = toc.lookByLink({ fragment: href.fragment, isAngleBracketLink });
			if (header) {
				yield { range: header.declarationLocation.range, kind: lsp.DocumentHighlightKind.Write };
			}
		}

		for (const link of links) {
			if (link.href.kind === HrefKind.Internal && looksLikePathToResource(this.#configuration, link.href.path, targetDoc)) {
				if (link.source.hrefFragmentRange && toc.getLinkSlug(link.href.fragment, link.source.isAngleBracketLink).equals(slug)) {
					yield {
						range: modifyRange(link.source.hrefFragmentRange, link.source.hrefPathRange.end),
						kind: lsp.DocumentHighlightKind.Read,
					};
				}
			}
		}
	}

	*#getHighlightsForLinkPath(path: URI, links: readonly MdLink[]): Iterable<lsp.DocumentHighlight> {
		const targetDoc = tryAppendMarkdownFileExtension(this.#configuration, path) ?? path;
		for (const link of links) {
			if (link.href.kind === HrefKind.Internal && looksLikePathToResource(this.#configuration, link.href.path, targetDoc)) {
				yield {
					range: link.source.hrefPathRange,
					kind: lsp.DocumentHighlightKind.Read,
				};
			}
		}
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
