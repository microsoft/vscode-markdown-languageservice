/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { MdTableOfContentsProvider, TableOfContents, TocEntry } from '../tableOfContents.js';
import { findLinkAtPosition, HrefKind, InternalHref, MdLink, MdLinkKind } from '../types/documentLink.js';
import { translatePosition } from '../types/position.js';
import { modifyRange, rangeContains } from '../types/range.js';
import { getDocUri, ITextDocument } from '../types/textDocument.js';
import { isSameResource, looksLikePathToResource } from '../util/path.js';
import { URI } from '../util/vscodeUri.js';
import { tryAppendMarkdownFileExtension } from '../workspace.js';
import { getMatchingReferenceLinks, MdLinkProvider } from './documentLinks.js';
import { getFilePathRange } from './rename.js';

export class MdDocumentHighlightProvider {

	readonly #configuration: LsConfiguration;
	readonly #tocProvider: MdTableOfContentsProvider;
	readonly #linkProvider: MdLinkProvider;

	constructor(
		configuration: LsConfiguration,
		tocProvider: MdTableOfContentsProvider,
		linkProvider: MdLinkProvider,
	) {
		this.#configuration = configuration;
		this.#tocProvider = tocProvider;
		this.#linkProvider = linkProvider;
	}

	public async getDocumentHighlights(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<lsp.DocumentHighlight[]> {
		const toc = await this.#tocProvider.getForDocument(document);
		if (token.isCancellationRequested) {
			return [];
		}

		const { links, definitions } = await this.#linkProvider.getLinks(document);
		if (token.isCancellationRequested) {
			return [];
		}

		const link = findLinkAtPosition(links, position);
		if (link) {
			if (link.href.kind === HrefKind.Reference || (link.kind === MdLinkKind.Definition && rangeContains(link.ref.range, position))) {
				const refs = getMatchingReferenceLinks(links, link, toc, definitions);
				if (refs.length) {
					return refs.map(ref => ref.kind === MdLinkKind.Definition
						? { range: ref.ref.range, kind: lsp.DocumentHighlightKind.Write }
						: { range: ref.source.hrefRange, kind: lsp.DocumentHighlightKind.Read });
				}
			} else if (link.href.kind === HrefKind.External) {
				return [...this.#getHighlightsForExternalLink(link.href.uri, links)];
			} else if (link.source.hrefFragmentRange && rangeContains(link.source.hrefFragmentRange, position)) {
				return [...this.#getHighlightsForLinkFragment(document, link.href, links, toc)];
			} else {
				return [...this.#getHighlightsForLinkPath(link.href.path, links)];
			}
		}

		const header = toc.lookupByPosition(position);
		return header ? [...this.#getHighlightsForHeader(document, header, links, toc)] : [];
	}

	*#getHighlightsForHeader(document: ITextDocument, header: TocEntry, links: readonly MdLink[], toc: TableOfContents): Iterable<lsp.DocumentHighlight> {
		yield { range: header.declarationLocation.range, kind: lsp.DocumentHighlightKind.Write };

		const docUri = getDocUri(document);
		for (const link of links) {
			if (link.href.kind === HrefKind.Internal
				&& toc.lookupByFragment(link.href.fragment) === header
				&& link.source.hrefFragmentRange
				&& isSameResource(link.href.path, docUri)
			) {
				yield {
					range: modifyRange(link.source.hrefFragmentRange, translatePosition(link.source.hrefFragmentRange.start, { characterDelta: -1 })),
					kind: lsp.DocumentHighlightKind.Read,
				};
			}
		}
	}

	*#getHighlightsForLinkFragment(document: ITextDocument, href: InternalHref, links: readonly MdLink[], toc: TableOfContents): Iterable<lsp.DocumentHighlight> {
		const targetDoc = tryAppendMarkdownFileExtension(this.#configuration, href.path);
		if (!targetDoc) {
			return;
		}

		const fragment = href.fragment.toLowerCase();

		if (isSameResource(targetDoc, getDocUri(document))) {
			const header = toc.lookupByFragment(fragment);
			if (header) {
				yield { range: header.declarationLocation.range, kind: lsp.DocumentHighlightKind.Write };
			}
		}

		for (const link of links) {
			if (link.href.kind === HrefKind.Internal && looksLikePathToResource(this.#configuration, link.href.path, targetDoc)) {
				if (link.source.hrefFragmentRange && link.href.fragment.toLowerCase() === fragment) {
					yield {
						range: modifyRange(link.source.hrefFragmentRange, translatePosition(link.source.hrefFragmentRange.start, { characterDelta: -1 })),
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
					range: getFilePathRange(link),
					kind: lsp.DocumentHighlightKind.Read,
				};
			}
		}
	}

	*#getHighlightsForExternalLink(uri: URI, links: readonly MdLink[]): Iterable<lsp.DocumentHighlight> {
		for (const link of links) {
			if (link.href.kind === HrefKind.External && isSameResource(link.href.uri, uri)) {
				yield {
					range: getFilePathRange(link),
					kind: lsp.DocumentHighlightKind.Read,
				};
			}
		}
	}
}
