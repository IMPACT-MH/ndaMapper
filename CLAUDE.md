# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

NDA Data Structure Validator - A Next.js web application for exploring NIMH Data Archive (NDA) data structures and validating CSV files against NDA requirements. The app fetches real-time data from NDA APIs and integrates with an IMPACT-MH backend database.

## Development Commands

```bash
# Start development server
npm run dev

# Build for production
npm run build

# Start production server
npm start

# Run linter
npm run lint

# Check access control and limits on the AI routes (needs a build; uses a fake LLM)
npm run build && npm run test:research
```

Development server runs at http://localhost:3000

## Architecture

### Tech Stack
- **Framework**: Next.js 14 (App Router)
- **UI**: React 18, Tailwind CSS, Lucide icons
- **APIs**: NDA public API, IMPACT-MH backend API

### Application Structure

The app has 4 main features/tabs:
1. **Data Dictionary** (`DataCategorySearch`) - Search structures by category/data type tags and research partners
2. **Data Structures** (`DataStructureSearch`) - Search and view structure details
3. **Data Elements** (`DataElementSearch`) - Search by field/element names
4. **Reverse Lookup** (`CSVHeaderAnalyzer`) - Find structures from CSV headers

Navigation flow: Users typically start at Data Dictionary → select a structure → validate CSV against it.

### Key Components

**`src/app/components/HomePage.js`**
- Main orchestrator component managing all tab state and data fetching
- Handles database filtering toggle (filters NDA results to IMPACT-MH database)
- Coordinates navigation between tabs
- Manages shared state: search terms, selected structure, CSV file, validation results

**`src/app/components/DataStructureSearch.js`**
- Primary search interface for finding data structures
- Displays structure metadata and data elements
- Integrates CSV validation when a file is uploaded
- Shows category/data type tags for each structure

**`src/app/components/CSVValidator.js`**
- Validates uploaded CSV files against selected structure
- Maps CSV headers to expected data elements
- Validates cell values against type/range requirements
- Auto-standardizes common formats (handedness, binary Y/N values)
- Generates downloadable corrected CSV

**`src/app/components/CSVHeaderAnalyzer.js`**
- Reverse lookup: analyzes CSV headers to suggest matching structures
- Scores matches based on header overlap
- Enables "Element to Structure" workflow

### API Integration

**External APIs:**
- **NDA API** (`https://nda.nih.gov/api`) - Public NDA data dictionary
  - `/datadictionary/v2/datastructure` - Search structures
  - `/datadictionary/datastructure/{shortName}` - Get structure details
  - `/datadictionary/datastructure/dataElement/{field}` - Find element
- **IMPACT-MH API** (`https://nda.impact-mh.org/api/v1`) - Backend database
  - `/data-structures` - Get database structures and elements
  - `/tags` - Get custom category/data type tags
  - `/tags/{id}/dataStructures` - Get structures with specific tag

**Local API Routes** (`src/app/api/v1/`)
- Proxy routes to IMPACT-MH backend
- Handle CORS and caching
- Use custom HTTPS client (`src/lib/api-client.js`) that accepts self-signed certificates

### Utilities

**`src/utils/csvUtils.js`**
- CSV parsing with proper quote handling
- Used throughout CSV processing pipeline

**`src/utils/valueValidation.js`**
- Parses NDA value range specifications (e.g., "0::9999; -777; -999")
- Validates cell values against type and range constraints
- Handles both numeric ranges and categorical enums

**`src/utils/valueStandardization.js`**
- Normalizes common data formats (handedness: L/R/A, binary: Y/N/1/0)
- Transforms values to match NDA requirements
- Tracks transformation counts for user visibility

**`src/utils/fetchWithTimeout.js`**
- Wrapper for fetch with timeout handling
- Used for external API calls

### Data Flow Patterns

**Search Flow:**
1. User enters search term in HomePage tab
2. HomePage fetches matching structures from NDA API
3. Search matches against: shortName, title, categories, dataTypes, and research partners (submittedByProjects)
4. If database filter enabled, filter results to structures in IMPACT-MH database
5. Results sorted by relevance (exact match → partial match)
6. User selects structure → fetches full data elements

**Validation Flow:**
1. User uploads CSV and selects structure
2. CSVValidator parses headers and data
3. Maps CSV headers to structure's data elements (fuzzy matching)
4. Validates each cell value against element's type/range
5. Standardizes values where possible
6. Shows errors and allows download of corrected CSV

**Category/Tag Searches:**
- Format: `category:{name}` or `datatype:{name}`
- First checks for custom IMPACT-MH tags
- Falls back to NDA native categories/data types
- Supports both built-in NDA taxonomies and user-defined tags

### Database Filtering

The app includes a toggle to filter all searches to only structures present in the IMPACT-MH database:
- When enabled, fetches all database structures once on mount
- Filters NDA API results to only matching structures
- Extracts all unique data elements for element search
- Shows connection errors if IMPACT-MH API unavailable

### Research API Security (`/api/v1/research/*`)

The Research Assistant and Rosetta routes call a paid LLM, so they are locked down. Settings and limits live in the environment and are documented in `.env.example`.

- **`src/lib/research/guard.ts`** - Wrap every AI route in `withResearch(route, handler)`. It checks origin, session, enabled routes, rate limits, body size and concurrency before the handler runs
- **`src/lib/research/llm.ts`** - The only place that may create an Anthropic client. It reserves daily budget, caps output, sets deadlines, maps errors and logs usage (never prompts)
- **`src/lib/research/validate.ts`** - Validate all input here; throw `badRequest` for a 400
- **`src/lib/research/usageStore.ts`** - Rate limits and budgets in SQLite, shared by all processes on one host
- **`src/lib/research/session.ts`** and **`research/session/route.ts`** - A shared access code is exchanged for a signed cookie
- **`src/lib/researchClient.ts`**, **`src/hooks/useResearchSession.ts`** - Browser side; use `researchFetch` for these routes
- **`research/edits/[...path]/route.ts`** - The only way to change tags (categories, data types) or structure titles. Uses the same session, checks a fixed list of allowed edits, logs each one and forwards it to `BACKEND_API_URL`. Production nginx refuses these edits on the public `/api/v1/tags` and `/api/v1/data-structures/*/title` paths, because those go straight to the unprotected backend
- **`src/lib/research/editHistory.ts`**, **`research/edit-history/route.ts`** - Permanent record of every edit with its old value, in `edit-history.db` next to the usage database. An edit is recorded before it is sent and confirmed afterwards; the Audit Trail tab (`AuditTrail.tsx`) reads it
- **`src/lib/editClient.ts`** - Browser side of editing: call `ensureEditAccess()` before showing edit controls, and send changes with `sendEdit` (or the helpers in `src/utils/api.ts`). Never `fetch` an edit directly
- `pubmed` and `nda-structures` are public on purpose: dictionary pages load them without a session, and they never call the LLM
- `analyze`, `harmonize` and `mock` are off by default (`RESEARCH_ENABLED_ROUTES`)
- Do not add CORS headers to these routes, and read the client IP only from `X-Real-IP` (set by nginx)

### Rosetta Matching (NDA mode)

- **`src/lib/elementIndex.ts`** - In-memory search index of every element in the IMPACT-MH structures (rebuilt daily, about 17,000 elements), plus cached NDA dictionary lookups
- **`src/lib/rosettaMatch.ts`** - Gathers real candidates, then the LLM chooses among them by number. Anything not on the list is dropped. The matching rules (`NDA_CONVENTIONS`, `CHOOSING_RULES`) live here
- **`src/lib/rosettaSearch.ts`** - One description: two LLM calls (where to look, then choose). RDoC reuses it with known terms, which takes one call
- **`src/lib/rosettaBatch.ts`** - A whole CSV: `rosetta/plan` reads every row and groups them, `rosetta/match` matches up to 10 related rows together. Both count as the `rosetta` route
- **`src/utils/rosettaCsv.ts`** - Reads the CSV; recognises description, name and values columns and REDCap data dictionaries
- **`scripts/rosetta-eval/`** - Cases with known answers. Run it before and after changing prompts or candidate search; it uses the real API (about $2 for everything). Do not tune against the `fresh` set

## Important Notes

- All searches use debouncing (300ms) to avoid excessive API calls
- The app defaults to Data Dictionary tab on every page load/refresh
- Structure searches handle both shortName and title matching with normalization (removes hyphens/underscores)
- Data Dictionary search includes research partners: typing a research partner name (e.g., "JASPer") returns all associated structures
- Research partner search uses case-insensitive partial matching against `submittedByProjects` field from IMPACT-MH database
- CSV validation performs automatic value standardization and tracks transformations
- Custom tags in IMPACT-MH database override NDA native category/datatype searches
- API routes include 5-minute caching to reduce backend load
