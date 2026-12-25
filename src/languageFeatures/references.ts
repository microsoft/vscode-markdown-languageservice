/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { ILogger, LogLevel } from '../logging.js';
import { IMdParser } from '../parser.js';
import { MdTableOfContentsProvider, TocHeaderEntry, TocHtmlIdEntry } from '../tableOfContents.js';
import { HrefKind, MdLink, MdLinkKind } from '../types/documentLink.js';
import { translatePosition } from '../types/position.js';
import { areRangesEqual, modifyRange, rangeContains } from '../types/range.js';
import { getDocUri, ITextDocument } from '../types/textDocument.js';
import { Disposable } from '../util/dispose.js';
import { isSameResource, looksLikeMarkdownUri, looksLikePathToResource } from '../util/path.js';
import { URI } from '../util/vscodeUri.js';
import { IWorkspace, statLinkToMarkdownFile } from '../workspace.js';
import { MdWorkspaceInfoCache } from '../workspaceCache.js';

export enum MdReferenceKind {
	Link = 1,
	Header = 2,
	HtmlId = 3,
}

export interface MdReferenceBase {
	readonly kind: MdReferenceKind;
	readonly isTriggerLocation: boolean;
	readonly isDefinition: boolean;
	readonly location: lsp.Location;
}

/**
 * A link in a markdown file.
 */
export interface MdLinkReference extends MdReferenceBase {
	readonly kind: MdReferenceKind.Link;
	readonly link: MdLink;
}

/**
 * A header in a markdown file.
 */
export interface MdHeaderReference extends MdReferenceBase {
	readonly kind: MdReferenceKind.Header;
	readonly header: TocHeaderEntry;
}

/**
 * An HTML id attribute in a markdown file.
 */
export interface MdHtmlIdReference extends MdReferenceBase {
	readonly kind: MdReferenceKind.HtmlId;
	readonly htmlId: TocHtmlIdEntry;
}

export type MdReference = MdLinkReference | MdHeaderReference | MdHtmlIdReference;

/**
 * Stateful object that computes references for markdown files.
 */
export class MdReferencesProvider extends Disposable {

	readonly #configuration: LsConfiguration;
	readonly #parser: IMdParser;
	readonly #workspace: IWorkspace;
	readonly #tocProvider: MdTableOfContentsProvider;
	readonly #linkCache: MdWorkspaceInfoCache<readonly MdLink[]>;
	readonly #logger: ILogger;

	public constructor(
		configuration: LsConfiguration,
		parser: IMdParser,
		workspace: IWorkspace,
		tocProvider: MdTableOfContentsProvider,
		linkCache: MdWorkspaceInfoCache<readonly MdLink[]>,
		logger: ILogger,
	) {
		super();

		this.#configuration = configuration;
		this.#parser = parser;
		this.#workspace = workspace;
		this.#tocProvider = tocProvider;
		this.#linkCache = linkCache;
		this.#logger = logger;
	}

	async provideReferences(document: ITextDocument, position: lsp.Position, context: lsp.ReferenceContext, token: lsp.CancellationToken): Promise<lsp.Location[]> {
		const allRefs = await this.getReferencesAtPosition(document, position, token);
		return allRefs
			.filter(ref => context.includeDeclaration || !ref.isDefinition)
			.map(ref => ref.location);
	}

	public async getReferencesAtPosition(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<MdReference[]> {
		this.#logger.log(LogLevel.Debug, 'ReferencesProvider.getReferencesAtPosition', { document: document.uri, version: document.version });

		const toc = await this.#tocProvider.getForDocument(document, { includeHtmlIds: true });
		if (token.isCancellationRequested) {
			return [];
		}

		const header = toc.entries.find(entry => rangeContains(entry.declarationLocation.range, position));
		if (header) {
			if (header.kind === 'header') {
				return this.#getReferencesToHeader(document, header, token);
			} else if (header.kind === 'html-id') {
				return this.#getReferencesToHtmlId(document, header, token);
			} else {
				return [];
			}
		} else {
			return this.#getReferencesToLinkAtPosition(document, position, token);
		}
	}

	public async getReferencesToFileInWorkspace(resource: URI, token: lsp.CancellationToken): Promise<MdReference[]> {
		this.#logger.log(LogLevel.Debug, 'ReferencesProvider.getAllReferencesToFileInWorkspace', { resource });

		const allLinksInWorkspace = await this.#getAllLinksInWorkspace();
		if (token.isCancellationRequested) {
			return [];
		}

		return Array.from(this.#findLinksToFile(resource, allLinksInWorkspace, undefined));
	}

	async #getReferencesToHeader(document: ITextDocument, header: TocHeaderEntry, token: lsp.CancellationToken): Promise<MdReference[]> {
		const links = await this.#getAllLinksInWorkspace();
		if (token.isCancellationRequested) {
			return [];
		}

		const references: MdReference[] = [];

		references.push({
			kind: MdReferenceKind.Header,
			isTriggerLocation: true,
			isDefinition: true,
			location: header.declarationLocation,
			header,
		});

		for (const link of links) {
			if (link.href.kind === HrefKind.Internal
				&& link.href.fragment
				&& looksLikePathToResource(this.#configuration, link.href.path, getDocUri(document))
				&& this.#parser.slugifier.fromFragment(link.href.fragment).equals(header.slug)
			) {
				references.push({
					kind: MdReferenceKind.Link,
					isTriggerLocation: false,
					isDefinition: false,
					link,
					location: { uri: link.source.resource.toString(), range: link.source.hrefRange },
				});
			}
		}

		return references;
	}

	async #getReferencesToHtmlId(document: ITextDocument, htmlId: TocHtmlIdEntry, token: lsp.CancellationToken): Promise<MdReference[]> {
		const links = await this.#getAllLinksInWorkspace();
		if (token.isCancellationRequested) {
			return [];
		}

		const references: MdReference[] = [];

		references.push({
			kind: MdReferenceKind.HtmlId,
			isTriggerLocation: true,
			isDefinition: true,
			location: htmlId.declarationLocation,
			htmlId,
		});

		for (const link of links) {
			if (link.href.kind === HrefKind.Internal
				&& looksLikePathToResource(this.#configuration, link.href.path, getDocUri(document))
				&& this.#parser.slugifier.fromFragment(link.href.fragment).equals(htmlId.slug)
			) {
				references.push({
					kind: MdReferenceKind.Link,
					isTriggerLocation: false,
					isDefinition: false,
					link,
					location: { uri: link.source.resource.toString(), range: link.source.hrefRange },
				});
			}
		}

		return references;
	}

	async #getReferencesToLinkAtPosition(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<MdReference[]> {
		const docLinks = (await this.#linkCache.getForDocs([document]))[0];
		if (token.isCancellationRequested) {
			return [];
		}

		for (const link of docLinks) {
			if (link.kind === MdLinkKind.Definition) {
				// We could be in either the ref name or the definition
				if (rangeContains(link.ref.range, position)) {
					return Array.from(this.#getReferencesToLinkReference(docLinks, link.ref.text, { resource: getDocUri(document), range: link.ref.range }));
				} else if (rangeContains(link.source.hrefRange, position)) {
					return this.#getReferencesToLink(docLinks, link, position, token);
				}
			} else {
				if (rangeContains(link.source.hrefRange, position)) {
					return this.#getReferencesToLink(docLinks, link, position, token);
				}
			}
		}

		return [];
	}

	async #getReferencesToLink(docLinks: Iterable<MdLink>, sourceLink: MdLink, triggerPosition: lsp.Position, token: lsp.CancellationToken): Promise<MdReference[]> {
		if (sourceLink.href.kind === HrefKind.Reference) {
			return Array.from(this.#getReferencesToLinkReference(docLinks, sourceLink.href.ref, { resource: sourceLink.source.resource, range: sourceLink.source.hrefRange }));
		}

		// Otherwise find all occurrences of the link in the workspace
		const allLinksInWorkspace = await this.#getAllLinksInWorkspace();
		if (token.isCancellationRequested) {
			return [];
		}

		if (sourceLink.href.kind === HrefKind.External) {
			const references: MdReference[] = [];

			for (const link of allLinksInWorkspace) {
				if (link.href.kind === HrefKind.External && isSameResource(link.href.uri, sourceLink.href.uri)) {
					const isTriggerLocation = sourceLink.source.resource.fsPath === link.source.resource.fsPath && areRangesEqual(sourceLink.source.hrefRange, link.source.hrefRange);
					references.push({
						kind: MdReferenceKind.Link,
						isTriggerLocation,
						isDefinition: false,
						link,
						location: { uri: link.source.resource.toString(), range: link.source.hrefRange },
					});
				}
			}
			return references;
		}

		const resolvedResource = await statLinkToMarkdownFile(this.#configuration, this.#workspace, sourceLink.href.path);
		if (token.isCancellationRequested) {
			return [];
		}

		const references: MdReference[] = [];

		if (resolvedResource && this.#isMarkdownPath(resolvedResource) && sourceLink.href.fragment && sourceLink.source.hrefFragmentRange && rangeContains(sourceLink.source.hrefFragmentRange, triggerPosition)) {
			const toc = await this.#tocProvider.get(resolvedResource, { includeHtmlIds: true });
			const entry = toc?.lookupByFragment(sourceLink.href.fragment);
			if (entry && entry.kind === 'header') {
				references.push({
					kind: MdReferenceKind.Header,
					isTriggerLocation: false,
					isDefinition: true,
					location: entry.declarationLocation,
					header: entry,
				});
			} else if (entry && entry.kind === 'html-id') {
				references.push({
					kind: MdReferenceKind.HtmlId,
					isTriggerLocation: false,
					isDefinition: true,
					location: entry.declarationLocation,
					htmlId: entry,
				});
			}

			for (const link of allLinksInWorkspace) {
				if (link.href.kind !== HrefKind.Internal || !looksLikePathToResource(this.#configuration, link.href.path, resolvedResource)) {
					continue;
				}

				if (this.#parser.slugifier.fromHeading(link.href.fragment).equals(this.#parser.slugifier.fromHeading(sourceLink.href.fragment))) {
					const isTriggerLocation = sourceLink.source.resource.fsPath === link.source.resource.fsPath && areRangesEqual(sourceLink.source.hrefRange, link.source.hrefRange);
					references.push({
						kind: MdReferenceKind.Link,
						isTriggerLocation,
						isDefinition: false,
						link,
						location: { uri: link.source.resource.toString(), range: link.source.hrefRange },
					});
				}
			}
		} else { // Triggered on a link without a fragment so we only require matching the file and ignore fragments
			references.push(...this.#findLinksToFile(resolvedResource ?? sourceLink.href.path, allLinksInWorkspace, sourceLink));
		}

		return references;
	}

	async #getAllLinksInWorkspace(): Promise<readonly MdLink[]> {
		return (await this.#linkCache.values()).flat();
	}

	#isMarkdownPath(resolvedHrefPath: URI) {
		return this.#workspace.hasMarkdownDocument(resolvedHrefPath) || looksLikeMarkdownUri(this.#configuration, resolvedHrefPath);
	}

	*#findLinksToFile(resource: URI, links: readonly MdLink[], sourceLink: MdLink | undefined): Iterable<MdReference> {
		for (const link of links) {
			if (link.href.kind !== HrefKind.Internal || !looksLikePathToResource(this.#configuration, link.href.path, resource)) {
				continue;
			}

			// Exclude cases where the file is implicitly referencing itself
			if (link.source.hrefText.startsWith('#') && link.source.resource.fsPath === resource.fsPath) {
				continue;
			}

			const isTriggerLocation = !!sourceLink && sourceLink.source.resource.fsPath === link.source.resource.fsPath && areRangesEqual(sourceLink.source.hrefRange, link.source.hrefRange);
			const pathRange = this.#getPathRange(link);
			yield {
				kind: MdReferenceKind.Link,
				isTriggerLocation,
				isDefinition: false,
				link,
				location: { uri: link.source.resource.toString(), range: pathRange },
			};
		}
	}

	*#getReferencesToLinkReference(allLinks: Iterable<MdLink>, refToFind: string, from: { resource: URI; range: lsp.Range }): Iterable<MdReference> {
		for (const link of allLinks) {
			let ref: string;
			if (link.kind === MdLinkKind.Definition) {
				ref = link.ref.text;
			} else if (link.href.kind === HrefKind.Reference) {
				ref = link.href.ref;
			} else {
				continue;
			}

			if (ref === refToFind && link.source.resource.fsPath === from.resource.fsPath) {
				const isTriggerLocation = from.resource.fsPath === link.source.resource.fsPath && (
					(link.href.kind === HrefKind.Reference && areRangesEqual(from.range, link.source.hrefRange)) || (link.kind === MdLinkKind.Definition && areRangesEqual(from.range, link.ref.range)));

				const pathRange = this.#getPathRange(link);
				yield {
					kind: MdReferenceKind.Link,
					isTriggerLocation,
					isDefinition: link.kind === MdLinkKind.Definition,
					link,
					location: { uri: from.resource.toString(), range: pathRange },
				};
			}
		}
	}

	/**
	 * Get just the range of the file path, dropping the fragment
	 */
	#getPathRange(link: MdLink): lsp.Range {
		return link.source.hrefFragmentRange
			? modifyRange(link.source.hrefRange, undefined, translatePosition(link.source.hrefFragmentRange.start, { characterDelta: -1 }))
			: link.source.hrefRange;
	}
}
