# LibreDiary User Guide

Welcome to LibreDiary: a self-hosted workspace for notes, docs, and databases. This guide covers everything you need to know as a user.

---

## Getting Started

### Creating Your Account

1. You will receive an email invitation from your organisation administrator
2. Click the invitation link and complete the registration form
3. Set a strong password (minimum 8 characters)
4. Confirm your email address if required by your instance

### Logging In

- Email & Password: Enter your credentials on the login page
- OAuth: Click "Sign in with GitHub" or "Sign in with Google" if configured
- Sessions: Your session persists across browser tabs. You can view and revoke active sessions from your profile

### Your Profile

Access your profile from the top-right avatar menu:

- Name: Update the name that others see
- Locale: Choose your preferred language (17+ languages supported)
- Sessions: View active sessions across devices and revoke any you don't recognise
- OAuth Accounts: Link or unlink GitHub/Google accounts

---

## Organisations

LibreDiary supports multiple organisations. Each organisation is an isolated workspace with its own pages, databases, templates, and members.

### Switching Organisations

Use the organisation switcher in the sidebar to switch between workspaces.

### Creating an Organisation

Click "Create Organisation" from the workspace switcher. You will need:

- Name: The name that others see for your organisation
- Slug: A URL-friendly identifier (auto-generated from the name)

### Organisation Roles

| Role       | Permissions                                      |
| ---------- | ------------------------------------------------ |
| **Owner**  | Full control, can delete org, transfer ownership |
| **Admin**  | Manage members, invites, and settings            |
| **Member** | Create and edit pages, databases, and files      |

### Inviting Members

Admins can invite new members by email. Invitations can be resent or cancelled from the organisation settings.

---

## Pages

Pages are the core building blocks of LibreDiary. Each page is a rich-text document powered by a block-based editor.

### Creating a Page

- Click the **+** button in the sidebar
- Or use the keyboard shortcut to create a new page

### Page Tree

Pages are organised in a tree hierarchy. You can:

- Nest pages: Drag a page onto another to make it a child
- Reorder: Drag pages to change their position
- Breadcrumbs: Navigate the hierarchy using breadcrumbs at the top

### Editor Features

#### Block Types

- Paragraphs: Standard text blocks
- Headings: H1, H2, H3 levels
- Lists: Bullet, numbered, and task lists
- Code Blocks: Syntax-highlighted code with language selection
- Callouts: Highlighted information blocks (info, warning, success, error)
- Toggles: Collapsible sections
- Images: Uploaded or linked images
- Tables: Data tables with resizable columns

#### Slash Commands

Type `/` anywhere in the editor to open the slash command menu. Quick access to all block types and formatting options.

#### Formatting

- Bold: `Ctrl/Cmd + B`
- Italic: `Ctrl/Cmd + I`
- Underline: `Ctrl/Cmd + U`
- Code: `Ctrl/Cmd + E`
- Link: `Ctrl/Cmd + K`
- Strikethrough: `Ctrl/Cmd + Shift + X`

#### Drag & Drop

Hover over any block to reveal the drag handle on the left. Drag blocks to reorder content within a page.

### Page Icons

Click the page icon (or "Add icon" placeholder) to set an emoji icon for your page. Icons appear in the sidebar tree and breadcrumbs.

### Favourites

Star a page to pin it to your favourites section at the top of the sidebar. Favourites are per-user and can be reordered.

### Trash & Restore

Deleted pages go to the trash and can be restored within 30 days. After 30 days, trashed pages are permanently deleted.

To restore: open Trash from the sidebar, find the page, and click "Restore".

### Page History

A version is a copy of the title and text of a page at one time. Open **Version history** to see the versions of a page.

To bring back a version:

1. Select the version. Its text appears as a preview.
2. Read the preview.
3. Select **Restore Version**.

LibreDiary keeps the replaced title and text as a new version with the label **Before restore**. Drawings and notes on images and PDF files do not change.

Some versions are from an older release and have no saved text. Such a version can contain older text than its date states. The editor cannot hold all of some of these versions. You can read and copy them, but you cannot bring them back.

You cannot bring back a version if you can only view the page.

On a page that is open for live editing, LibreDiary brings back only the text of the version. The title does not change. Each member who has the page open sees the change at once. Before the change, LibreDiary keeps the replaced text in **Saved copies**. If LibreDiary cannot keep the replaced text, it changes nothing. The notes on the page stay, and LibreDiary adds the notes of an older version.

---

## Real-Time Collaboration

Two or more members can edit a page at the same time when the page is open for live editing. Each member sees the changes of the others at once.

### Live cursors

You see the cursor and the selection of each other member. A label in a different colour shows the name of each member.

### How a page starts live editing

A page from an older release has one saved text. Live editing starts on that page when a member who can edit it opens it. These conditions apply:

1. Your administrator turned live editing on for the server.
2. You are online.
3. LibreDiary compares the saved text with the live copy of the page. If the two copies are the same, or one of them is empty, the page starts live editing.
4. If the two copies are different, the page waits for a choice. Refer to "When a page has two copies".

Pages switch one at a time, when a member opens them. LibreDiary keeps each text that it replaces as a saved copy. It deletes nothing.

A page that is not open for live editing stays editable. One member at a time saves the text. If another member saved the page first, LibreDiary does not save your text. Your device keeps it, and a message tells you.

### When a page has two copies

Some pages have two copies that are not the same. A banner then shows: "This page has two different copies. Compare them and choose what to keep."

1. Select **Compare the copies**.
2. Look at each difference. Select **Keep this one** or **Keep both**.
3. To choose for the whole page, use **Keep everything from** one copy, or **Keep both copies everywhere**.
4. Select **Show the page I will get** to read the result.
5. Select **Use my choices**.

Nothing changes until you select **Use my choices**. Select **Not now** to choose later. The page stays editable while it waits.

LibreDiary keeps the text that you do not keep. It keeps both original copies as saved copies on the server. An administrator can find them.

If you can only view the page, the notice says: "Two copies of this page exist. A member who can edit will choose."

### Text held on this device

Your device can hold text that is not on the page. For example, an edit that did not reach the server, or text that an assistant or another app sent to the page. A banner then shows on the page. Select **Compare with the page** to choose what to keep. The compare screen works like the screen for two copies.

To see all copies on this device, open **Account settings**. The list **Copies held on this device** shows each copy. Select **Open the page** to compare a copy with the page. If you can no longer edit the page, the page shows **Download my copy** and **Delete my copy**.

### Saved copies

A saved copy is text that a change replaced. LibreDiary makes a saved copy in these cases:

- A page starts live editing.
- A member makes a choice between two copies.
- A member brings back a saved copy.
- Changes from a device go into a live page.

Open **Version history** on a page to see its saved copies. They show below the versions. Select a copy to read it. A member who can edit the page can then do one of these:

- Select **Compare with the page** to choose part of the copy.
- Select **Replace the page with this copy**.

LibreDiary keeps the page as it is now as a saved copy first, so you can go back. You can bring back a copy only while the page is open for live editing and connected.

On a canvas, select **Saved copies**. Select **Add these elements to the canvas** to bring back the elements of a copy. LibreDiary deletes no element from the canvas.

Copies of changes from your own device are visible only to you. Other members see all other saved copies of the page.

LibreDiary does not delete saved copies automatically. An administrator can delete old copies. Refer to the Admin Guide.

---

## Sharing & Permissions

### Page Permissions

Control who can view or edit specific pages:

| Level        | Description         |
| ------------ | ------------------- |
| **Can View** | Read-only access    |
| **Can Edit** | Full editing access |

### Share Links

Create shareable links for pages:

- Public pages: Accessible to anyone with the link
- Share links with expiration: Time-limited access tokens
- Access tracking: See who accessed your shared pages

---

## Comments & Mentions

### Comments

- Click the comment icon on any block to add an inline comment
- Comments support threaded replies
- Resolve comments when the discussion is complete

### @Mentions

Type `@` followed by a name to mention another user. They will receive a notification.

---

## Databases

Databases let you organise structured data with multiple views.

### Creating a Database

Create a database from the sidebar or within a page. Each database starts with a default table view.

### Property Types

| Type         | Description                      |
| ------------ | -------------------------------- |
| Text         | Plain text                       |
| Number       | Numeric values                   |
| Select       | Single-choice dropdown           |
| Multi-Select | Multiple-choice tags             |
| Date         | Date picker                      |
| Checkbox     | Boolean toggle                   |
| URL          | Clickable links                  |
| Email        | Email addresses                  |
| Person       | User assignment                  |
| Relation     | Link to another database         |
| Rollup       | Aggregated values from relations |
| Formula      | Calculated values                |
| File         | File attachments                 |

### Views

| View         | Description                                      |
| ------------ | ------------------------------------------------ |
| **Table**    | Spreadsheet-style rows and columns               |
| **Kanban**   | Drag-and-drop board grouped by a select property |
| **Calendar** | Month/week view grouped by a date property       |
| **Gallery**  | Visual card grid                                 |
| **Gantt**    | Timeline bars with dependencies                  |

Each view can have its own filters, sorting, and visible properties.

### Gantt View

A Gantt view shows each row as a bar on a timeline. The bar starts on the start date of the row and stops on the end date.

To set up a Gantt view:

1. Click "Add view" and select "Gantt".
2. In "Start date", select a date property.
3. In "End date", select a date property. Or, in "Duration (days)", select a number property.
4. In "Depends on", select a relation property that links to the same database.

"Progress", "Colour by" and "Group by" are optional. Progress uses a number from 0 to 100. Colour uses the colours of a select property. Groups use a select property or a person property.

A row with the same start date and end date shows as a milestone. A duration of 0 also shows as a milestone. A row with no start date shows in the task list with no bar.

A dependency is the "finish-to-start" type. Each task starts on the day after its predecessors end.

To change the dates of a task:

- Drag the bar to move the task.
- Drag an end of the bar to change the start date or the end date.
- Select the bar and push the Left or Right arrow key to move the task one day.
- Select the bar and push Shift with the Left or Right arrow key to change the end date.

When a task moves later, its dependent tasks also move later. A dependent task keeps its length. A dependent task does not move earlier.

To change the dependencies of a task, click the arrow button in the task list. LibreDiary does not let you make a loop of dependencies. If a loop is already in the data, the view shows the tasks in the loop. Until you delete the loop, dependent tasks do not move and the critical path is hidden.

The critical path shows the tasks that set the last day of the project. These tasks have a red outline. To show or hide the critical path, use the "Critical path" box.

To export the full chart as an image, click "Export PNG".

---

## Templates

Save time with reusable templates.

### Using Templates

Browse the template library and click "Use Template" to create a new page from a template.

### Creating Templates

Create a template from scratch or convert an existing page to a template. Templates can be categorised for easy discovery.

### Importing from Notion

You can import a Notion export as templates. Each top-level page in the export becomes one template in the "Other" category.

1. In Notion, export the page as "Markdown & CSV" or as "HTML".
2. In LibreDiary, open the template library.
3. Click "Import from Notion".
4. Choose the zip file.

The import keeps headings, text styles, lists, to-do lists, quotes, code blocks, tables, web links and images. A Notion database (CSV file) linked from a page becomes a table.

The import does not keep these items:

- Sub-pages. Their link text stays, but the link goes.
- Database properties, views and relations. A database becomes a plain table.
- Raw HTML and content that the editor cannot show.

After the import, a summary shows the number of templates, images and tables, and the number of items that the import did not keep.

Limits:

- The zip file can be 25 MB at most. Its unpacked content can be 100 MB at most.
- An export can have 25 top-level pages and 200 images at most.
- The import does not use a page that is larger than 5 MB.
- The import refuses a zip with a file path that points outside the archive.
- The import is not available in an end-to-end encrypted workspace, because it sends page content to the server.

---

## File Attachments

Upload files to your pages or databases:

- Supported formats: Images, PDFs, documents, and more
- Size limits: Configured by your administrator
- Storage: Files are stored securely (local, S3, or MinIO depending on configuration)

---

## Join an encrypted workspace

A new member of an encrypted workspace needs a passphrase and access. An owner or admin of the workspace gives access.

1. Open the workspace. A banner shows above the page.
2. Select **Set passphrase** in the banner.
3. Type a passphrase of 8 characters or more.
4. Type the passphrase again.
5. Select **Set passphrase**.
6. Copy or download the recovery key. LibreDiary shows this key one time only.
7. Select **I have saved my recovery key in a safe place**.
8. Select **Continue**.
9. Ask an owner or admin to unlock the workspace.
10. Ask that person to open the **Members** page.
11. Ask that person to select **Grant Access** next to your name. A dialog shows them your key fingerprint, which is 30 digits that identify your key.
12. Open your account settings. The section **Encryption key** shows the same fingerprint. If your keys are locked, select **Unlock** first.
13. Read the digits to that person, in person or on a call. All digits must be the same.
14. Ask that person to select **Grant access** in the dialog.
15. Select **Unlock** in the banner.
16. Type your passphrase.
17. Select **Unlock**.

Until step 14 is complete, the banner tells you that you do not have access.

If the digits are different, reload the app and unlock again. Then ask that person to open the dialog again. If the digits stay different, do not ask for access. Tell your administrator.

Your fingerprint changes one time, when your account gets its post-quantum key.

## Unlock an encrypted workspace

An encrypted workspace uses a passphrase to protect your content. Your browser holds the encryption key in memory only. Thus the workspace starts locked each time you reload the page or sign in. While it stays locked, the header can show that a save failed. You also cannot add an image, a PDF or another file.

If you have a passphrase, LibreDiary asks for it when you open a locked workspace. The passphrase stays on your device. You need a network connection to unlock.

1. Type your passphrase in the **Encryption passphrase** field.
2. Select **Unlock**.

To continue while the workspace stays locked, select **Not now** or press Escape. A banner then shows above the page. To open the dialog again, select **Unlock** in the banner.

- You cannot unlock before you set a passphrase. Refer to **Join an encrypted workspace**.
- If you forgot your passphrase, select **Forgot passphrase?** and use your recovery key. After a recovery, an administrator may need to give you access again.
- If LibreDiary tells you that you have no access, reload the page first. A tab that was open before an update can show this message although you have access. If the message stays, ask an administrator of the workspace to grant access.
- If LibreDiary tells you that your key did not open, reload the app and unlock again. If the message stays, tell an administrator.
- If LibreDiary shows **Update the app**, select **Update now**. Your content does not change.

A quick capture with body text waits on your device while the workspace stays locked. LibreDiary creates the page after you unlock the workspace. If you sign out first, LibreDiary deletes the capture.

When you sign out, LibreDiary clears the encryption keys from memory.

## What works in an encrypted workspace

In an encrypted workspace, your browser encrypts the page content before it sends it. The server keeps only the encrypted text. Thus a feature that needs the server to read the page content does not work there.

| Feature                             | In an encrypted workspace                                         |
| ----------------------------------- | ----------------------------------------------------------------- |
| Write and edit pages                | Works                                                             |
| Titles, icons and the page tree     | Works. The server can read them.                                  |
| Public pages and share links        | Not available. Earlier public pages and share links stop working. |
| AI write and AI translate           | Not available. The menus do not show.                             |
| Search in page content              | Not available                                                     |
| Import from Notion                  | Not available                                                     |
| Page content through the MCP server | Not available. Other page fields work.                            |
| Export to Markdown                  | Works. Your browser makes the file.                               |

### Files in an encrypted workspace

Your browser encrypts each new file before it sends it. This includes images, page covers, PDF files and files in database cells. The server keeps only the encrypted file. The server can still read the name, type and size of the file.

- To see a file, unlock the workspace. Your browser decrypts the file and keeps it in memory only.
- To open a file in a database cell, select it. Your browser decrypts the file and saves it as a download.
- If your key does not open a file, LibreDiary shows the message "This file cannot be decrypted."
- The browser puts the images into a Markdown export. A message tells you if an image is not in the exported file.
- The workspace logo is not encrypted.
- Files that you added before you enabled encryption stay readable by the server.

If an owner disables encryption, the files that your browser encrypted stay encrypted. LibreDiary keeps the keys that open these files. To see such a file, select **Unlock** at the file and type your passphrase. Your browser does not encrypt files that you add after that.

A person who gets access after encryption stops does not hold the key. That person sees the message "You do not hold the key that opens this file."

If an owner enables encryption again, LibreDiary uses the same key. The owner must hold this key.

---

## Search

Use the search bar (`Ctrl/Cmd + K`) to find pages across your organisation.

### Search Features

- Full-text search: Searches page titles and content
- Typo tolerance: Finds results even with minor spelling mistakes
- Faceted filtering: Filter by date range, author, and more
- Instant results: Results appear as you type

---

## Notifications

LibreDiary notifies you about:

- Comments on your pages
- @mentions
- Organisation invitations
- Shared page access

### Notification Preferences

Customise which notifications you receive and how (in-app, email, or both) from your notification settings.

---

## AI Features

If enabled by your administrator, LibreDiary includes AI-powered features:

### AI Writing Assistant

Select text and use the AI menu to:

- Generate: Create content from a prompt
- Expand: Elaborate on selected text
- Summarise: Condense selected text
- Improve: Enhance writing quality

### Translation

Translate page content into 31 supported languages. Translations are cached for performance.

---

## Data Export (GDPR)

You have the right to export all your data:

1. Go to Settings > Privacy
2. Click "Request Data Export"
3. Download the archive when ready

### Account Deletion

Request account deletion from the privacy settings. There is a 30-day grace period during which you can cancel the deletion.

---

## Keyboard Shortcuts

| Shortcut               | Action                  |
| ---------------------- | ----------------------- |
| `Ctrl/Cmd + K`         | Open search             |
| `Ctrl/Cmd + B`         | Bold                    |
| `Ctrl/Cmd + I`         | Italic                  |
| `Ctrl/Cmd + U`         | Underline               |
| `Ctrl/Cmd + E`         | Inline code             |
| `Ctrl/Cmd + Shift + X` | Strikethrough           |
| `Ctrl/Cmd + K`         | Add link                |
| `/`                    | Open slash command menu |
| `@`                    | Mention a user          |

---

## Offline Access

You can read and edit your work with no internet connection. LibreDiary keeps a copy of your work in the browser on this device. When the connection comes back, LibreDiary sends your changes to the server.

### Install the app

LibreDiary is a web app that you can install. An installed app opens in its own window, and it opens with no connection.

1. Open LibreDiary in Chrome, Edge or Safari.
2. Select the install option in the browser menu. In Safari on an iPhone or iPad, select **Share**, then **Add to Home Screen**.

### What works offline

- You can read and edit each page that you opened on this device. To keep a page on this device at all times, open the menu of the page in the sidebar. Then select **Keep offline**.
- You can read each database that you opened on this device. You can add rows, change cells and delete rows. Other database changes need a connection.
- You can change the title and the icon of a page that you opened on this device. Your device keeps the change and sends it to the server when the connection comes back.
- You can add an image to a page. The image shows on your device at once. Other people see a placeholder until your device sends the image to the server.
- Images that you looked at before show offline.

### The sync status

The header shows the sync status:

| Status                     | Meaning                                                              |
| -------------------------- | -------------------------------------------------------------------- |
| Offline: 3 changes waiting | There is no connection. Your device keeps 3 changes.                 |
| Syncing 3 changes          | Your device sends 3 changes to the server.                           |
| Synced                     | The server has all of your changes. This status shows for 3 seconds. |
| 1 overwritten value        | A database change that you made offline replaced a newer value.      |

One change is one database change, one image, or one page with edits that the server did not confirm. A page with a new title or icon that waits on your device also counts as one change.

### Changes made offline

This section applies to a page that is open for live editing.

Your device keeps a copy of the page as it was at the last sync. When the connection comes back, LibreDiary compares three copies: the last synced copy, your copy and the page on the server.

- If you and another member changed different paragraphs, LibreDiary adds your changes. It does not ask you.
- If you and another member changed the same paragraph, LibreDiary sends nothing. The page opens with the text from the server. A banner tells you that your device holds text that is not on the page. Select **Compare with the page** and choose what to keep.

If the connection was off for 30 seconds or less, LibreDiary adds your changes with no review.

LibreDiary keeps your changes on this device and on the server until you choose. Only you can see the copy on the server.

### Page titles and icons

The last change to reach the server stays. Another person can change a title or an icon while you are offline. Your change then replaces their change when your device sends it. LibreDiary does not show a marker and does not keep their value.

### Overwritten values

Two people can change the same database cell while one of them is offline. The last change to reach the server stays. LibreDiary keeps the value that it replaced. A marker shows on the cell in table view.

1. Select the marker on the cell.
2. Select **Restore their value** to put the replaced value back.
3. Select **Keep mine** to keep your value.

### Storage limit

When the copies take more space than the storage limit, LibreDiary deletes copies of pages that you do not keep, oldest opened first. A kept page can become larger when you edit it or when LibreDiary updates it. If your kept pages then use more than the limit, LibreDiary shows a warning. It does not delete a kept page. To clear the warning, raise the limit in **Account settings** or stop keeping a page.

### Limits

- The copy is in this browser only. Another browser or device does not have it.
- When you sign out or lock encryption, LibreDiary deletes the copy and all changes that wait on this device.
- In an encrypted workspace, your device sends images only while the workspace is unlocked.
- The server can refuse a change. For example, a deleted row, a page in the trash or an image type that is not permitted. LibreDiary then deletes the change and shows a message.

---

Developed by [Akaal Creatives](https://www.akaalcreatives.com)
