/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import * as lsp from 'vscode-languageserver-protocol';
import { URI } from '../util/vscodeUri.js';
import { rangeContains } from './range.js';

export enum HrefKind {
	External,
	Internal,
	Reference,
	Unresolved
}

export interface ExternalHref {
	readonly kind: HrefKind.External;
	readonly uri: URI;
	readonly rawTarget: string;
}

export interface InternalHref {
	readonly kind: HrefKind.Internal;
	readonly path: URI;
	readonly fragment: string;
}

export interface ReferenceHref {
	readonly kind: HrefKind.Reference;
	readonly ref: string;
	readonly syntax: 'shortcut' | 'collapsed' | 'full';
	readonly heading?: 'resolved' | 'unresolved';
}

export type LinkHref = ExternalHref | InternalHref | ReferenceHref;

export interface MdLinkSource {
	/**
	 * The full range of the link.
	 */
	readonly range: lsp.Range;

	/**
	 * The file where the link is defined.
	 */
	readonly resource: URI;

	/**
	 * The range of the entire link target.
	 *
	 * This includes the opening `(`/`[` and closing `)`/`]`.
	 *
	 * For `[boris](/cat.md#siberian "title")` this would be the range of `(/cat.md#siberian "title")`
	 */
	readonly targetRange: lsp.Range;

	/**
	 * The link destination, with character references decoded for HTML attributes.
	 *
	 * For `[boris](/cat.md#siberian "title")` this would be `/cat.md#siberian`
	 *
	 */
	readonly hrefText: string;

	/**
	 * The original text of just the link's path in code.
	 *
	 * For `[boris](/cat.md#siberian "title")` this would be `/cat.md`
	 */
	readonly hrefPathText: string;

	/** The source range of the path, excluding the fragment separator. */
	readonly hrefPathRange: lsp.Range;

	/** HTML attributes may spell '#' as a character reference. */
	readonly htmlAttribute?: { readonly fragmentSeparator: string };

	/**
	 * The range of the path in this link.
	 *
	 * Does not include whitespace or the link title.
	 *
	 * For `[boris](/cat.md#siberian "title")` this would be the range of `/cat.md#siberian`
	 */
	readonly hrefRange: lsp.Range;

	/**
	 * The range of the fragment within the path.
	 *
	 * For `[boris](/cat.md#siberian "title")` this would be the range of `siberian`
	 */
	readonly hrefFragmentRange: lsp.Range | undefined;

	readonly isAngleBracketLink: boolean;

	/**
	 * The range of the link title if there is one
	 *
	 * For `[boris](/cat.md#siberian "title")` this would be `"title"`
	 */
	readonly titleRange: lsp.Range | undefined;
}

export enum MdLinkKind {
	/** Standard Markdown link syntax: `[text][ref]` or `[text](http://example.com)` */
	Link = 1,

	/** Link definition: `[def]: http://example.com` */
	Definition = 2,

	/** Auto link: `<http://example.com>` */
	AutoLink = 3,
}

export interface MdInlineLink<HrefType = LinkHref> {
	readonly kind: MdLinkKind.Link;
	readonly source: MdLinkSource;
	readonly href: HrefType;
}

export interface MdLinkDefinition {
	readonly kind: MdLinkKind.Definition;
	/** Loose definitions remain navigable, but cleanup must not delete rendered paragraph text. */
	readonly isInParagraph: boolean;
	readonly container: 'list' | 'blockquote' | undefined;
	readonly source: MdLinkSource;
	readonly ref: {
		readonly range: lsp.Range;
		readonly text: string;
	};
	/** The label is still a declaration when its destination needs a workspace folder. */
	readonly href: ExternalHref | InternalHref | { readonly kind: HrefKind.Unresolved };
}

export interface MdAutoLink {
	readonly kind: MdLinkKind.AutoLink;
	readonly source: MdLinkSource;
	readonly href: ExternalHref;
}

export type MdLink = MdInlineLink | MdLinkDefinition | MdAutoLink;

// Unresolved labels in headings are title text for navigation and rename, but still participate in diagnostics.
function isHeadingText(link: MdLink): boolean {
	return link.href.kind === HrefKind.Reference && link.href.heading === 'unresolved';
}

export function findLinkAtPosition(links: readonly MdLink[], position: lsp.Position): MdLink | undefined {
	return links.find(link => (rangeContains(link.source.hrefRange, position) && link.href.kind !== HrefKind.Unresolved && !isHeadingText(link))
		|| (link.kind === MdLinkKind.Definition && rangeContains(link.ref.range, position)));
}

/**
 * A map that lets you look up definitions by reference name.
 */
export class LinkDefinitionSet implements Iterable<MdLinkDefinition> {
	readonly #map = new ReferenceLinkMap<MdLinkDefinition>();

	constructor(links: Iterable<MdLink>) {
		for (const link of links) {
			if (link.kind === MdLinkKind.Definition) {
				if (!this.#map.has(link.ref.text)) {
					this.#map.set(link.ref.text, link);
				}
			}
		}
	}

	public [Symbol.iterator](): Iterator<MdLinkDefinition> {
		return this.#map[Symbol.iterator]();
	}

	public lookup(ref: string): MdLinkDefinition | undefined {
		return this.#map.lookup(ref);
	}
}

function normalizeRefName(ref: string): string {
	// CommonMark folds case and collapses spaces, tabs and line endings, but does not compose Unicode accents.
	const label = ref.replace(/[ \t\r\n]+/g, ' ').replace(/^ | $/g, '');

	// Lower then upper handles expansions such as sharp S to SS. Dotless i must stay distinct from I.
	const lower = label.toLowerCase();
	return lower.includes('\u0131')
		? lower.replace(/[^\u0131]+/gu, part => part.toUpperCase())
		: lower.toUpperCase();
}

export function* getReferenceLabelMatches(links: Iterable<MdLink>, trigger: MdLink): Iterable<{ link: MdLink; range: lsp.Range }> {
	const key = normalizeRefName(trigger.kind === MdLinkKind.Definition ? trigger.ref.text : trigger.source.hrefText);
	for (const link of links) {
		if (link.kind === MdLinkKind.Definition) {
			if (normalizeRefName(link.ref.text) === key) {
				yield { link, range: link.ref.range };
			}
		} else if (link.href.kind === HrefKind.Reference && !isHeadingText(link) && normalizeRefName(link.href.ref) === key) {
			yield { link, range: link.source.hrefRange };
		}
	}
}

export class ReferenceLinkMap<T> {
	readonly #map = new Map</* normalized ref */ string, T>();

	public set(ref: string, link: T) {
		this.#map.set(normalizeRefName(ref), link);
	}

	public lookup(ref: string): T | undefined {
		return this.#map.get(normalizeRefName(ref));
	}

	public has(ref: string): boolean {
		return this.#map.has(normalizeRefName(ref));
	}

	public [Symbol.iterator](): Iterator<T> {
		return this.#map.values();
	}
}
