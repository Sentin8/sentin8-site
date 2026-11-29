// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Sentin8:Site-Engine
// SPDX-License-Identifier: Apache-2.0

// Sentin8 override of the theme's `Footer/LinkItem`.
//
// Same reason as the navbar override: the stock component appends an
// external-link icon (aria-label "(opens in new tab)") to every absolute href.
// Footer items that set `target: '_self'` do not open a tab, so the icon and
// its label would be false. The override suppresses both in that case and is
// otherwise byte-for-byte stock behaviour.
//
// Rendered by sites at `src/theme/Footer/LinkItem/index.js`.

import React from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import isInternalUrl from '@docusaurus/isInternalUrl';

export default function FooterLinkItem({ item }) {
  const { to, href, label, prependBaseUrlToHref, className, target, ...props } = item;
  const toUrl = useBaseUrl(to);
  const normalizedHref = useBaseUrl(href, { forcePrependBaseUrl: true });

  // Only claim "external, opens elsewhere" when it actually does.
  const showExternalIcon =
    Boolean(href) && !isInternalUrl(href) && target !== '_self';

  return (
    <Link
      className={clsx('footer__link-item', className)}
      {...(href
        ? { href: prependBaseUrlToHref ? normalizedHref : href }
        : { to: toUrl })}
      target={target}
      {...props}>
      {label}
      {/* The external-link glyph carries the "(opens in new tab)" aria-label.
          It is rendered only when the link really does open elsewhere, so a
          screen reader is never told something untrue. */}
      {showExternalIcon ? (
        <svg
          width="13.5"
          height="13.5"
          aria-hidden="true"
          aria-label="(opens in new tab)"
          class="iconExternalLink_nPIU"
          viewBox="0 0 24 24">
          <path
            fill="currentColor"
            d="M21 13v10h-21v-19h12v2h-10v15h17v-8h2zm3-12h-10.988l4.035 4-6.977 7.07 2.828 2.828 6.977-7.07 4.125 4.172v-11z"
          />
        </svg>
      ) : null}
    </Link>
  );
}
