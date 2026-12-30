/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { ILogger, LogLevel } from '../logging.js';
import { MdTableOfContentsProvider, TableOfContents, TocEntry, TocHeaderEntry, TocHtmlIdEntry } from '../tableOfContents.js';
import { findLinkAtPosition, getReferenceLabelMatches, HrefKind, LinkDefinitionSet, MdLink, MdLinkKind } from '../types/documentLink.js';
import { areRangesEqual, rangeContains } from '../types/range.js';
import { getDocUri, ITextDocument } from '../types/textDocument.js';
import { coalesce } from '../util/arrays.js';
import { Disposable } from '../util/dispose.js';
import { isSameResource, looksLikeMarkdownUri, looksLikePathToResource, parseLocationInfoFromFragment } from '../util/path.js';
import { URI } from '../util/vscodeUri.js';
import { createTargetMatcher, IWorkspace, statLinkToMarkdownFile } from '../workspace.js';
import { MdWorkspaceInfoCache } from '../workspaceCache.js';
import { getLinkAtPosition } from './documentLinks.js';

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
	readonly containingLink?: MdLink;
}

export type MdReference = MdLinkReference | MdHeaderReference | MdHtmlIdReference;

function fragmentReference(link: MdLink, trigger?: MdLink): MdLinkReference {
	return {
		kind: MdReferenceKind.Link,
		isTriggerLocation: link === trigger,
		isDefinition: false,
		link,
		location: { uri: link.source.resource.toString(), range: link.source.hrefRange },
	};
}

/**
 * Stateful object that computes references for markdown files.
 */
export class MdReferencesProvider extends Disposable {

	readonly #configuration: LsConfiguration;
	readonly #workspace: IWorkspace;
	readonly #tocProvider: MdTableOfContentsProvider;
	readonly #linkCache: MdWorkspaceInfoCache<readonly MdLink[]>;
	readonly #logger: ILogger;

	public constructor(
		configuration: LsConfiguration,
		workspace: IWorkspace,
		tocProvider: MdTableOfContentsProvider,
		linkCache: MdWorkspaceInfoCache<readonly MdLink[]>,
		logger: ILogger,
	) {
		super();

		this.#configuration = configuration;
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

		const [docLinks] = await this.#linkCache.getForDocs([document]);
		if (token.isCancellationRequested) {
			return [];
		}

		const link = await getLinkAtPosition(document, docLinks, position, this.#tocProvider);
		if (link) {
			return this.#getReferencesToLink(document, docLinks, link, position, token);
		}

		const toc = await this.#tocProvider.getForDocument(document, { includeHtmlIds: true });
		if (token.isCancellationRequested) {
			return [];
		}

		const entry = toc.lookupByPosition(position);
		if (!entry) {
			return [];
		}

		const targets = await this.#tocProvider.getForContainingDoc(document, token, { includeHtmlIds: true }, toc);
		return this.#getAnchorReferences(document, targets, entry, token);
	}

	async getBlockDefinition(document: ITextDocument, label: string) {
		const [links] = await this.#linkCache.getForDocs([document]);
		const definition = new LinkDefinitionSet(links).lookup(label);
		return definition?.isInParagraph ? undefined : definition;
	}

	async #getAnchorReferences(document: ITextDocument, toc: TableOfContents, entry: TocEntry, token: lsp.CancellationToken, trigger?: MdLink): Promise<MdReference[]> {
		const location = entry.declarationLocation;
		let declaration: MdHeaderReference | MdHtmlIdReference;
		if (entry.kind === 'header') {
			declaration = { kind: MdReferenceKind.Header, isTriggerLocation: !trigger, isDefinition: true, location, header: entry };
		} else {
			const [links] = await this.#linkCache.getForDocs([document]);
			const link = findLinkAtPosition(links, location.range.start);
			const containingLink = link?.href.kind === HrefKind.Reference && await this.getBlockDefinition(document, link.href.ref) ? link : undefined;
			declaration = { kind: MdReferenceKind.HtmlId, isTriggerLocation: !trigger, isDefinition: true, location, htmlId: entry, containingLink };
		}
		if (toc.lookupBySlug(entry.slug) !== entry) {
			return [declaration];
		}
		const links = await this.getLinksToAnchors(document, toc, [entry], token, trigger);
		return token.isCancellationRequested ? [] : [declaration, ...links.get(entry) ?? []];
	}

	public async getReferencesToFileInWorkspace(resource: URI, token: lsp.CancellationToken): Promise<MdReference[]> {
		this.#logger.log(LogLevel.Debug, 'ReferencesProvider.getAllReferencesToFileInWorkspace', { resource });

		const allLinksInWorkspace = await this.#getAllLinksInWorkspace();
		if (token.isCancellationRequested) {
			return [];
		}

		return Array.from(this.#findLinksToFile(resource, allLinksInWorkspace, undefined));
	}

	public async getLinksToAnchors(document: ITextDocument, toc: TableOfContents, anchors: readonly TocEntry[], token: lsp.CancellationToken, trigger?: MdLink): Promise<Map<TocEntry, MdLinkReference[]>> {
		const references = new Map<TocEntry, MdLinkReference[]>();
		// A link may open a target outside the enumerated workspace. Include its local links too.
		const uri = getDocUri(document);
		const context = this.#workspace.getContainingDocument?.(uri);
		let links: readonly MdLink[];
		if (context) {
			const cells = await Promise.all(Array.from(context.children, cell => this.#workspace.openMarkdownDocument(cell.uri)));
			links = (await this.#linkCache.getForDocs(coalesce(cells))).flat();
		} else {
			await this.#linkCache.getForDocs([document]);
			links = await this.#getAllLinksInWorkspace();
		}
		if (token.isCancellationRequested) {
			return references;
		}

		const wanted = new Set(anchors);
		const matches = createTargetMatcher(this.#configuration, this.#workspace, uri);
		for (const link of links) {
			if (link.href.kind !== HrefKind.Internal || !link.href.fragment) {
				continue;
			}

			if (!await matches(link.href.path)) {
				continue;
			}
			if (token.isCancellationRequested) {
				return references;
			}

			const anchor = toc.lookByLink({ fragment: link.href.fragment, isAngleBracketLink: link.source.isAngleBracketLink });
			if (!anchor || !wanted.has(anchor)) {
				continue;
			}
			let refs = references.get(anchor);
			if (!refs) {
				refs = [];
				references.set(anchor, refs);
			}
			refs.push(fragmentReference(link, trigger));
		}

		return references;
	}

	async #getReferencesToLink(document: ITextDocument, docLinks: readonly MdLink[], sourceLink: MdLink, triggerPosition: lsp.Position, token: lsp.CancellationToken): Promise<MdReference[]> {
		if (sourceLink.href.kind === HrefKind.Reference || sourceLink.href.kind === HrefKind.Unresolved || (sourceLink.kind === MdLinkKind.Definition && rangeContains(sourceLink.ref.range, triggerPosition))) {
			return Array.from(getReferenceLabelMatches(docLinks, sourceLink), ({ link, range }) => ({
				kind: MdReferenceKind.Link,
				isTriggerLocation: link === sourceLink,
				isDefinition: link.kind === MdLinkKind.Definition,
				link,
				location: { uri: document.uri, range },
			}));
		}

		if (sourceLink.href.kind === HrefKind.Internal && sourceLink.source.hrefFragmentRange && rangeContains(sourceLink.source.hrefFragmentRange, triggerPosition)) {
			const { path, fragment } = sourceLink.href;
			if (!fragment || parseLocationInfoFromFragment(fragment)) {
				return [];
			}
			const resource = await statLinkToMarkdownFile(this.#configuration, this.#workspace, path);
			const toc = resource && this.#isMarkdownPath(resource) && !token.isCancellationRequested
				? await this.#tocProvider.getForLink(resource, token)
				: undefined;
			const entry = toc?.lookByLink({ fragment, isAngleBracketLink: sourceLink.source.isAngleBracketLink });
			if (toc && entry && !token.isCancellationRequested) {
				const target = await this.#workspace.openMarkdownDocument(URI.parse(entry.declarationLocation.uri));
				if (target && !token.isCancellationRequested) {
					return this.#getAnchorReferences(target, toc, entry, token, sourceLink);
				}
				return [];
			}
			// Only existing files can have aliases. Unresolved notebook fragments stay cell-local.
			const matches = resource && !this.#workspace.getContainingDocument?.(resource)
				? createTargetMatcher(this.#configuration, this.#workspace, resource)
				: (candidate: URI) => isSameResource(candidate, path);
			const links = await this.#getAllLinksInWorkspace();
			const references: MdLinkReference[] = [];
			for (const link of links) {
				if (token.isCancellationRequested) {
					return [];
				}
				if (link.href.kind === HrefKind.Internal && link.href.fragment === fragment
					&& !toc?.lookByLink({ fragment, isAngleBracketLink: link.source.isAngleBracketLink })
					&& await matches(link.href.path)) {
					references.push(fragmentReference(link, sourceLink));
				}
			}
			return references;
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

		return Array.from(this.#findLinksToFile(resolvedResource ?? sourceLink.href.path, allLinksInWorkspace, sourceLink));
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
			yield {
				kind: MdReferenceKind.Link,
				isTriggerLocation,
				isDefinition: false,
				link,
				location: { uri: link.source.resource.toString(), range: link.source.hrefPathRange },
			};
		}
	}

}
