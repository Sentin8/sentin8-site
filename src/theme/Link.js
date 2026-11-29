// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Sentin8:Site-Engine
// SPDX-License-Identifier: Apache-2.0

// Sentin8 override of Docusaurus' `<Link>` theme component.
//
// WHY THIS EXISTS
//
// Docusaurus decides new-tab behaviour itself, with no config switch. In
// `@docusaurus/core/lib/client/exports/Link.js` the external branch is
// unconditional:
//
//     <a href={targetLink} {...(targetLinkUnprefixed && !isInternal
//         && { target: '_blank', rel: 'noopener noreferrer' })} {...props}/>
//
// so EVERY external anchor in rendered content - markdown links, admin docs,
// harvested README/DESIGN pages - opens a new tab. The engine's own components
// were fixed separately; this file covers the rest, which the theme renders.
//
// The platform convention is same-tab navigation: a Sentin8 site is a set of
// documents, and a reader following a reference expects the back button to
// return them to where they were.
//
// This override changes exactly one thing - it drops `target="_blank"` and the
// now-pointless `rel="noopener noreferrer"` (they exist only to defend a new
// tab) for external links. Everything else is delegated to the stock Link
// component so internal routing, prefetching, broken-link collection, the hash
// router, and `activeClassName` keep working untouched.
//
// `@theme-original/Link` is resolved by Docusaurus when a site adopts this
// component, so this file must live at `src/theme/Link.js` in the site.

import React from 'react';
import OriginalLink from '@theme-original/Link';

// Absolute http(s) URL - the only shape Docusaurus marks external.
function isExternal(href) {
  return typeof href === 'string' && /^https?:\/\//i.test(href);
}

function Link({ href, to, ...props }) {
  const url = href || to;
  const external = isExternal(url);

  // Delegate internal navigation wholesale: React-Router navigation,
  // prefetching, active-route styling, and broken-link checks all live there.
  if (!external) {
    return <OriginalLink href={href} to={to} {...props} />;
  }

  const { target: _droppedTarget, rel: _droppedRel, ...rest } = props;
  return <OriginalLink href={href} to={to} {...rest} />;
}

export default Link;
