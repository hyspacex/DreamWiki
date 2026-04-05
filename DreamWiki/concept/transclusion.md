---
title: "Transclusion"
type: concept
tags: [transclusion, Ted Nelson, Project Xanadu, hypertext, content reuse]
confidence: high
related: ["[[Ted Nelson]]", "[[Project Xanadu]]", "[[hypertext]]"]
last_compiled: 2026-04-05T06:10:33.002Z
---
**Transclusion** is the concept of including content from one document inside another by reference rather than by copying, allowing the original content to be updated in one place and reflected everywhere it appears.

## How It Works
Transclusion creates a live reference to content rather than duplicating it. When document A transcludes content from document B, the content appears in document A but is stored only in document B. If document B is updated, the change automatically appears in document A and all other documents that transclude it. This maintains a single source of truth while allowing content to appear in multiple contexts.

The mechanism requires a system that can resolve references at display time, fetching the current version of the transcluded content from its source. This is fundamentally different from copying and pasting, which creates independent duplicates that diverge over time.

## Where It Appears
[[Ted Nelson]] introduced the concept as part of [[Project Xanadu]], his vision for a universal hypertext system. Transclusion was intended to solve problems of version management, attribution, and content reuse. In Nelson's vision, every quotation would be a transclusion—a live reference to the original source that would automatically update if the source changed and would enable automatic royalty payments to authors.

Modern web technologies provide crude approximations of transclusion:
- **iframes**: Embed external web pages within a page, but with limited control and integration.
- **Web components**: Allow reusable components but typically involve copying code rather than true transclusion.
- **Server-side includes**: Allow including content from other files, but typically at build time rather than dynamically.

None of these fully realize Nelson's vision of seamless, bidirectional transclusion with automatic attribution and version management.

## Related Concepts
- **[[Project Xanadu]]**: Nelson's hypertext system where transclusion was a core feature.
- **[[Ted Nelson]]**: Coined the term and designed transclusion as part of his hypertext vision.
- **Two-way links**: Transclusion requires the source document to know it's being transcluded, making it related to Xanadu's two-way link model.
- **Version management**: Transclusion enables automatic version updates across all documents that reference the same content.
- **Attribution**: Transclusion maintains a permanent link to the original source, enabling automatic attribution and royalty payments.
