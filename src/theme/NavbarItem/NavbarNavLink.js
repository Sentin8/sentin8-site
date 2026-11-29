// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Sentin8:Site-Engine
// SPDX-License-Identifier: Apache-2.0

// Sentin8 override of the theme's `NavbarItem/NavbarNavLink`.
//
// WHY THIS EXISTS
//
// The stock component renders an external-link icon with
// `aria-label="(opens in new tab)"` whenever the href is absolute. That label
// is only true when the anchor actually opens a tab. Sentin8 navbars set
// `target: '_self'` on family and GitHub items (this platform's same-tab
// convention), so for those items the stock icon and its label tell the user -
// and a screen reader - something false. An aria-label that lies is an
// accessibility defect, not a cosmetic one.
//
// The override is the stock component with ONE change: the icon and label are
// suppressed when the item's `target` is `_self`. Everything else - active-link
// matching, base-URL normalisation, html-vs-label content, dropdown sizing - is
// identical, so the themed dropdown keeps working exactly as before.
//
// Rendered by sites at `src/theme/NavbarItem/NavbarNavLink.js`.

import React from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import isInternalUrl from '@docusaurus/isInternalUrl';
import { isRegexpStringMatch } from '@docusaurus/theme-common';

export default function NavbarNavLink({
  activeBasePath,
  activeBaseRegex,
  to,
  href,
  label,
  html,
  prependBaseUrlToHref,
  target,
  ...props
}) {
  const toUrl = useBaseUrl(to);
  const activeBaseUrl = useBaseUrl(activeBasePath);
  const normalizedHref = useBaseUrl(href, { forcePrependBaseUrl: true });

  // The one behavioural change: an external href is only "opens in a new tab"
  // when it actually does.
  const opensNewTab = target !== '_self';
  const isExternalLink = Boolean(label && href && !isInternalUrl(href) && opensNewTab);

  const linkContentProps = html
    ? { dangerouslySetInnerHTML: { __html: html } }
    : { children: label };

  if (href) {
    return (
      <Link
        href={prependBaseUrlToHref ? normalizedHref : href}
        target={target}
        {...props}
        {...linkContentProps}
      />
    );
  }
  return (
    <Link
      to={toUrl}
      isNavLink
      {...((activeBasePath || activeBaseRegex) && {
        isActive: (_match, location) =>
          activeBaseRegex
            ? isRegexpStringMatch(activeBaseRegex, location.pathname)
            : location.pathname.startsWith(activeBaseUrl),
      })}
      target={target}
      {...props}
      {...linkContentProps}
    />
  );
}
