/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { findLinkAtPosition, HrefKind, LinkDefinitionSet, MdLink, MdLinkDefinition, MdLinkKind } from '../types/documentLink.js';
import { rangeContains } from '../types/range.js';
import { ITextDocument } from '../types/textDocument.js';
import { IWorkspace, statLinkToMarkdownFile } from '../workspace.js';
import { MdWorkspaceInfoCache } from '../workspaceCache.js';

export class MdDefinitionProvider {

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

	async provideDefinition(document: ITextDocument, position: lsp.Position, token: lsp.CancellationToken): Promise<lsp.Definition | undefined> {
		const [docLinks] = await this.#linkCache.getForDocs([document]);
		if (token.isCancellationRequested) {
			return [];
		}

		const link = findLinkAtPosition(docLinks, position);
		let definition: MdLinkDefinition | undefined;
		if (link) {
			if (link.href.kind === HrefKind.Reference || (link.kind === MdLinkKind.Definition && rangeContains(link.ref.range, position))) {
				const ref = link.kind === MdLinkKind.Definition ? link.ref.text : link.source.hrefText;
				definition = new LinkDefinitionSet(docLinks).lookup(ref);
			} else {
				return this.#getDefinitionOfLink(link, token);
			}
		}

		if (!definition || definition.isInParagraph) {
			const toc = await this.#tocProvider.getForDocument(document);
			if (token.isCancellationRequested) {
				return [];
			}
			const header = toc.lookupByPosition(position);
			if (header) {
				return header.declarationLocation;
			}
		}
		return definition ? { range: definition.source.range, uri: definition.source.resource.toString() } : undefined;
	}

	async #getDefinitionOfLink(sourceLink: MdLink, token: lsp.CancellationToken): Promise<lsp.Definition | undefined> {
		if (sourceLink.href.kind !== HrefKind.Internal || !sourceLink.href.fragment) {
			return undefined;
		}

		const resolvedResource = await statLinkToMarkdownFile(this.#configuration, this.#workspace, sourceLink.href.path);
		if (!resolvedResource || token.isCancellationRequested) {
			return undefined;
		}

		const toc = await this.#tocProvider.get(resolvedResource);
		return toc?.lookupByFragment(sourceLink.href.fragment)?.declarationLocation;
	}
}
