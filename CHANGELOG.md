# Changelog

All notable changes to this project.

## [Unreleased]

### Security

- **Electron 45** (from 43.2), with twelve published security fixes, one of them
  about what a page in a browser pane could reach. Electron 43 gets no more
  fixes from January 2027. **On a Mac this needs macOS 13 or newer.**

### Added

- **HTML files open as pages.** An `.html` file used to show as its code. From
  the file tree, search, the palette or an agent's `iaw open`, it now opens in
  a browser pane with its scripts, styles and pictures working. The page can
  reach its own folder and what is below it, nothing else on the disk. *View
  source* and *Edit* still show the code.

### Changed

- **The list of your prompts costs less as it grows.** A window is sent only the
  conversations that changed, not every prompt ever typed, and the list is
  saved at most every five minutes.
- **Less work while agents run.** An agent's animated title used to redraw the
  sidebar and tab strip and save every workspace to disk several times a
  second. Titles now reach the window at most a few times a second and are
  saved within half a minute.
- **The workspace file is written without holding up the terminals.** The wait
  for the disk used to happen on the thread that passes every pane's output on.
- **The git pane runs git only when something in the project changed** (Windows
  and macOS), instead of every 2.5 seconds; at least every 30 seconds anyway.
  Its status no longer takes git's index lock, so an agent's own `git add` at
  the same moment no longer fails on `index.lock`.
- **Releases start as drafts** and are made public with
  `npm run release -- --publish` once GitHub has attached the Windows and Linux
  files. GitHub no longer replaces the installer built on the Windows PC.

### Fixed

- **Undo keeps working after a project's git history is cleaned.** Its copies
  lean on what the project's own git holds; compacting, shrinking or removing
  the history from the Space pane now copies out what they need first. If
  something else cleaned it, Undo says which files it can no longer put back.
- **The tab strip stays where you scrolled it.** With more tabs than fit, it
  jumped back to the current one several times a second while an agent worked.
- **The editor could put one file's text under another file's name**, and save
  it there, when a file was opened while the last one was still loading.
- **A pane could speak for another**: record a conversation, a blocked state, a
  notice, a job or a status pill under another pane's name. In the worst case
  one agent could make the app type "continue" into another pane.
- **Text through `iaw` could arrive garbled** when a letter outside English was
  split between two reads.
- **Saving the workspace file retries** when a virus scanner holds it for a
  moment, and the rescue of an unreadable file is now written as safely as
  every other save.
- A closed browser pane, or a canvas drag the system cancelled, left something
  running behind it.

### Removed

- The parked Tauri and Wails versions, which were never built. Their last code
  is at the git tag `parked-hosts`.

## [1.4.3] — 2026-12-20

### Added

- **Codex works like Claude Code here.** Install it in Settings → Other agents,
  then pick **Trust all and continue** when Codex asks about its new hooks.
  - A pane that was in a Codex conversation reopens into it, can be forked into
    a split, and is released when idle like a Claude one.
  - **Undo…**, the turn summary, the prompt list, the token counts and find in
    the conversation read Codex's conversations too. OpenAI models are counted
    without a cost.
  - The ChatGPT plan's limits are shown under Claude's, as of Codex's last reply.
  - When Codex stops at the usage limit, the pane says until when, and the app
    types "continue" once it has reset, if that is less than a day away.
  - A task Codex suggests starts in Codex.
  - Installing also sets `daemon_auto_start = false` in Codex's `config.toml`.
    Codex otherwise runs every conversation in one shared program, which cannot
    tell which pane it is reporting for. Removing the integration takes it out.
- **Agents are told about more of what they can do here:** show you a file or
  page beside the chat, ask with buttons, put a status on the workspace's row,
  read or type into another pane, and wait for something to happen in one.
- **Undo what one prompt changed.** In a git project, the files are copied
  before each prompt. **Undo…** beside the turn summary, or on the pane's
  right-click menu, lists the files a prompt changed, whatever changed them, and
  puts back the ones you tick. An undo can be undone. Kept for a week outside
  the project; files over 20 MB and files git ignores are left out. Settings →
  Agents switches it off.
- **Keys and passwords stay out of the chat.** An agent that needs one asks with
  `iaw secret`; you type it into a box under **Waiting for you**, and the agent
  gets the path of a private file, deleted after a day.
- **Waiting out the usage limit.** A pane whose Claude stopped at the limit says
  when it carries on. Its shell is not released and the computer is kept awake
  for it (up to six hours), and you are told if the limit reset and Claude did
  not carry on.
- **Releasing an idle agent waits for long conversations.** Claude Code shortens
  a conversation of 200,000 tokens by itself after about 55 idle minutes; its
  shell now stays for the hour, so that it can.
- **Suggested tasks.** When an agent notices work outside what you asked, it can
  offer it as a card under **Waiting for you** (`iaw suggest`). Start it in a
  new tab, in a worktree of its own, or in the same agent, or dismiss it.
  Nothing starts by itself.
- **Point at something on a web page and tell your agent about it.** The pointer
  button in a browser pane: click the thing you mean, say what about it, and it
  is typed into the agent in that workspace with the element's name, styles and
  a picture of it. The click does not press anything on the page.
- **Run a task in the cloud.** Right-click a workspace, **Cloud**, **Run in the
  cloud…**: type the task, and a new tab starts a Claude Code session for that
  project on Anthropic's servers. It says first what the copy on GitHub is
  missing. **Bring a cloud session here…** continues one in a terminal.
- **Agents can use other programs on this computer (Windows).** `iaw screen`
  lists the windows, takes screenshots, and clicks, types, scrolls and drags.
  A pane asks you first, for ten minutes or until the app closes, and a panel
  on screen has a **Stop** button. It waits while you use the mouse or
  keyboard, refuses when a different window has come in the way since its
  last screenshot, and never clicks or types in ia_workspaces itself.
- **Icons for workspaces.** Right-click a workspace, **Icon**, and pick one of
  over 460, in groups and with a search box, to show in the sidebar and the overview instead of the dot. It is drawn
  in the workspace's colour and blinks as the dot does when something in there
  needs you. Saved workspace files carry it.
- **Font files open in the app, showing the file itself.** Double-click a
  `.ttf`, `.otf`, `.ttc`, `.woff` or `.woff2` in the files pane (or **View font**
  from its menu), or select one with an images pane open to preview it
  there: each face is listed with its names, its characters and a
  line at six sizes you can retype. The faces are loaded from the file under
  names of the app's own, so an installed font with the same name can never
  be shown in its place, as the system font viewer does; every face of a
  collection is shown, not just the first.

- **See a page as a phone, tablet, laptop or desktop** from the browser
  pane's `▯` button. A phone or tablet is laid out at its width in the
  middle of the pane, as a mobile browser with its user agent; a laptop or
  desktop wider than the pane is shown whole, zoomed out to fit. A badge in
  the address bar says which, and a click on it goes back to the pane's own
  size. Agents get the same with `iaw browser viewport --device phone`
  (`tablet`, `laptop`, `desktop`), the badge shows that too, and a
  screenshot of a page seen as a device is taken whole at the device's size.
- **More for agents driving the browser pane**, the rest of what Claude in
  Chrome offers:
  - `iaw browser eval --js CODE` (or `--file F.js`) runs a script in the
    page the way the DevTools console does: top-level `await`, the last
    value printed, a promise waited for, an element as its HTML, the page's
    own error message when it throws.
  - `iaw browser network [--failed] [--pattern RE]`: the page's requests
    with their status, or why they failed.
  - `iaw browser find --text WORDS`: just the snapshot lines that match,
    with their refs.
  - `iaw browser viewport --width W --height H [--mobile]` lays the page out
    at a phone's or a small window's size without changing the pane;
    `--reset` puts it back.
  - `iaw browser record --start [--fps N]` / `--stop [--out F.gif]`: an
    animated GIF of what the page showed meanwhile, to watch or share what
    was done. Only what changes is stored, so a still page costs nothing.
  - `iaw browser screenshot --ref N`: just that element, close up.
    `--width W --height H` lays the page out at that size just for the
    shot, whatever size the pane is. With the pane out of sight (another
    tab or workspace, the window minimised) a screenshot still works: the
    page's address is loaded again unseen, with the same sign-ins, and the
    answer says so. A browser pane on a tab nobody has opened since the app
    started is made, hidden, when an agent first asks for it.
    Everything else (reading, clicking, typing, eval) works
    on the pane's own page out of sight; a recording needs it on screen.
  - `console --pattern RE` keeps only matching lines.
- **Tabs in the browser pane.** `+` in the address bar or Ctrl+T opens one,
  and a link that opens a new tab (or a middle click on a link) now gets a
  tab in the pane instead of replacing the page. Ctrl+W closes, Ctrl+Tab and
  Ctrl+Shift+Tab switch, a middle click on a tab closes it. Tabs stay loaded
  while you look at another, and come back after a restart. The strip only
  shows once there are two, so a one-page pane looks as before, and with one
  tab Ctrl+W and Ctrl+Tab still close and switch the app's own tabs. Agents
  using `iaw browser` act on the tab on show; `iaw browser tabs` lists them,
  `tab --new [URL]`, `--select N` and `--close N` manage them, and a click
  that opens a new tab says so and carries on in it.
  Drag a tab along the strip to reorder.
- **Suggestions from history in the browser pane's address bar** as you
  type: the pages you went to, matched on the address and the title, most
  visited first. Arrow keys and Enter, or a click; Shift+Delete or `×`
  forgets one. The history stays on this computer. Words that are not an
  address are a **DuckDuckGo search** on Enter, and the list's first row
  says so before you press it; an address, a link or an agent's page never
  turns into a search.
- **A downloads list in the browser pane.** `⤓` appears in the address bar
  once something downloads, and the list opens by itself for a new one:
  progress, Cancel, and Open or Show in folder when it is done. A program
  (`.exe`, `.msi`, a script…) gets Show in folder only.
- **A right-click menu in the browser pane**, as a browser has: open a link
  in a new or background tab or in your own browser, copy or save a link or
  image, copy an image, cut/copy/paste in a field, find the selected text,
  back, forward, reload, print, and Inspect. **DevTools** for the page with
  F12 or Ctrl+Shift+I.
- **Find in page in the browser pane**: Ctrl+F (or `⌕` in the address bar),
  Enter and Shift+Enter for the next and previous match, Escape to close.
  Ctrl+L goes to the address bar.
- **`iaw browser upload` works on buttons that open the file dialog
  themselves** (itch.io's "Upload files", "Add screenshots"), where there is
  no file field to fill: the button is clicked with the dialog caught before
  it shows and answered with the files. Nothing opens on your screen.
- **`iaw browser type` types short text key by key**, so pick lists and tag
  fields that only listen to keys filter as you type. Long or multi-line text
  still goes in at once (a code editor would re-indent it key by key);
  `--keys` and `--paste` choose. `press --key ArrowDown` (and the other arrow
  keys) now arrives; before, the page got a key with no name.
- **Links that open a new tab, and sign-in popups, work in the browser
  pane.** A `target=_blank` link (or a middle click) opens in the pane
  instead of doing nothing, and a popup a page opens with `window.open` (how
  "Sign in with Google/GitHub" and payment pages work) gets a small window of
  its own that can talk back to the page, held to the pane's rules: same
  session, sandboxed, web addresses only. Anything else is still refused.
  Takes effect for browser panes opened after the update (restarting the app
  reopens them).
- **Shift+Enter starts a new line in Claude Code, OpenCode and Codex.** It
  used to send the message, like Enter. Panes now send these agents
  Alt+Enter for it, which is what Claude's `/terminal-setup` sets up in other
  terminals; no setup is needed here. Everywhere else (a shell prompt, vim, a
  REPL) Shift+Enter is still Enter.
- **Pull request on the workspace row.** A workspace whose branch has a
  GitHub pull request shows its number before the branch name, coloured by
  where it stands: green when approved or passing, red when checks failed or
  changes were requested, amber while checks run, purple once merged. Hover for
  the title and details; click to open it. Uses the GitHub CLI (`gh`) you are
  already signed in to, asks GitHub at most every few minutes per branch, and
  can be turned off under "Sidebar shows".
- **Agents can drive a browser pane.** `iaw browser` from a terminal pane
  works the browser pane in the same workspace (or the one `--pane` names):
  `open --url`, `snapshot` (every visible link, button and field, numbered),
  `click --ref N` or `--selector` (`--double` too), `hover`, `drag --ref N
  --to-ref M` (or `--dx/--dy`), `scroll [--dy]`, `fill --ref N --text`
  (inputs, textareas and rich-text editors), `type --text [--ref N]` (real
  typing, for editors that ignore a set value), `press --key` (also chords
  like `Ctrl+a`, `Shift+Tab`), `upload --ref N --file F [F2 ...]` (files into
  a file field, also the hidden one behind an uploader's Browse button;
  `--drop` drops them on a drop area instead), `wait --text T` (or
  `--selector`, `--url`, `--gone`, `--ms`), `dialog --accept|--dismiss`,
  `text`, `console [--errors]`, `screenshot [--out file.png] [--full]`,
  `back`, `reload`. Clicks, hovers, drags and scrolls are real mouse input at
  the element's place on screen; something covering the element is reported.
  Elements inside frames (from other sites too) and inside web components
  work like any other. An alert or confirm the page opens while the agent
  acts is held for the agent to answer. A popup window the page opens (a
  sign-in) is reached with `--popup` (`close --popup` closes it); a file the
  agent's click downloads goes straight to your Downloads folder, and
  `downloads` lists where. So an agent can open the app it is
  building, sign up, click through, and read the console errors itself.
  Reaching into a browser pane asks you first, like `iaw send`; the pane must
  have been opened in this run of the app. Agents are told about it, and
  about `iaw message`, when their session starts.
- **Agents can message each other without typing into a prompt.** `iaw
  message --pane ID --text "..."` leaves a message for the agent in another
  pane (`iaw list-panes` gives the ids). It is never typed in, so it cannot
  land in a half-written prompt or the middle of a turn: Claude Code, Codex
  and Gemini each pick it up through their own hooks when their current turn
  ends, and keep going to deal with it; Claude Code also gets waiting messages
  with your next prompt. The receiving workspace shows "✉ N waiting" until
  then. Sending to another pane asks you first, like `iaw send`, and the
  message tells the agent which pane it came from and how to reply. Set up
  Claude Code (and Codex/Gemini) again in Settings to install the hook.
- **Review notes for the agent, and Viewed marks, in the git pane.** Hover a
  line of a file's changes and click ✎ to leave a note on it. "Send to agent"
  types every note, each with its file, line number and the line itself, into
  the agent pane in that workspace as one paste; you read it and press Enter
  there (with several agent panes it asks which; with none, the notes go to
  the clipboard). Tick "Viewed" on a file you are done with: it greys out in
  the list, and the mark goes away by itself if the file changes again. Notes
  and marks are kept per repository and survive a restart.
- **Status pills scripts can set.** `iaw status set --name deploy --text
  "staging up" --tone ok` from any pane puts a small labelled pill beside the
  workspace's name; the same name again replaces it, and `iaw status clear
  [--name N]` removes it. Tones: neutral, info, ok, warn, error. A pill belongs
  to the pane that set it and goes when that pane's shell does.
- **Fork a Claude conversation into a split.** Right-click a pane that has
  had a Claude Code conversation: "Fork conversation into a split" opens a new
  pane beside it running `claude --resume <id> --fork-session`, a copy of the
  conversation under its own id. Try another direction there; the original
  carries on untouched.
- **Jump between prompts.** Ctrl+Shift+Up and Ctrl+Shift+Down (Cmd+Up and
  Cmd+Down on a Mac) scroll a pane to the previous or next command's prompt,
  with a brief highlight on the one landed on, so a long build's output can be
  skipped in one key. Works in shells with integration on (PowerShell, bash,
  zsh, fish); not inside full-screen programs.
- **Programs can copy to the clipboard (OSC 52).** vim's `"+y`, tmux, and
  anything running over SSH copy by sending the text to the terminal; panes
  now put it on the clipboard. Programs can never read the clipboard, output
  replayed after a restart is never copied again, and Settings has a switch
  to turn it off.
- **OpenCode notifications.** Panes tell OpenCode (and other OpenTUI programs)
  to send their notifications in a form the app reads, so "session done" and
  "needs you" arrive on the right pane. Turn on Notifications in OpenCode's
  own settings (Alerts) for it to send any.
- **OpenCode shows working and blocked.** OpenCode reports its state in-band
  (OSC 7501, the Program Status Protocol), and panes now read it: a pane running
  OpenCode turns working while it works and blocked, with its question, when it
  waits on a permission or a question, exactly like a Claude pane. No plugin or
  setting is needed. The state clears when OpenCode exits to the prompt.
- **Notifications say what the agent said.** Claude Code, Codex and Gemini
  notifications used to read "is waiting for you" or "finished responding"
  whatever happened. They now carry the agent's own words: "Claude needs your
  permission to use Bash", "Bash: npm test", the start of its last reply. The
  blocked bar shows the same text. Settings shows the installed hooks as out of
  date until you set them up again there; Codex then asks you to approve the
  changed ones once (/hooks).
- **Answer Claude's permission prompts from the app.** When Claude Code asks
  to run a tool, the pane's blocked bar and the inbox offer Allow, Allow (don't
  ask again) and Deny, so you can answer without going to the terminal.
  Claude's own dialog stays on screen and still works; whichever is answered
  first wins, and a key pressed in the terminal takes the buttons away. Set up
  Claude Code again in Settings to install the new hook.
- **Nothing outlives the session host (Windows).** Everything started in a
  pane, including what a build or an agent starts in the background and
  leaves behind, now runs inside one Windows job object owned by the session
  host. Quitting the app still leaves it all running; ending the host now ends
  all of it, instead of leaving orphans with no owner. Takes effect the next
  time the host starts; nothing about your workspaces changes. (The very first
  start compiles a small helper; on a slow machine that start may go without,
  and every later one has it.)
- **A flood of output no longer freezes the window.** `cat` of a large log, or
  a build printing at full speed, used to queue more than the terminal could
  draw until the whole window stopped responding. A pane that falls behind now
  pauses its own shell until it catches up, the way a slow terminal always
  has; nothing is dropped, and other panes are unaffected. Needs the session
  host started by this version; one already running carries on as before.
- **A crashed or frozen window comes back.** A window whose page crashes
  reloads by itself, with every pane and its running shell as it was (the
  shells never lived in the page). If it keeps crashing, it asks instead of
  looping. A window that stops responding offers Reload or Wait, and the
  question goes away if it recovers.
- **End all sessions.** Settings, Behaviour: ends every shell and everything
  started in one, then quits or reopens. Workspaces, tabs and panes are kept,
  and agent panes resume their conversations, as after a restart.
- **Taskbar count and bar.** The taskbar button shows how many panes are waiting
  on you (a red 1-9, then 9+), and its progress bar goes red while any pane is
  blocked and moves while agents work. Both follow Settings, Notifications,
  Taskbar alerts (formerly Flash the taskbar).
- **Notifications clear themselves.** Each pane keeps one desktop notification:
  a new one replaces its last, and answering or looking at the pane takes it
  out of the Action Center.
- **Copy Claude session name.** Right-click a pane's title bar, or a workspace,
  to copy the name a Claude Code session is reachable by, and paste it into
  another session to have the two talk.
- **Yoga, more stretches, and a choice of kinds.** 22 new break exercises — chair
  pose, warrior, tree, sun salutation, forward folds, a seated figure-four,
  eagle arms, finger and tendon glides, slow breathing, and on a mat child's
  pose, downward dog, sphinx and a lying twist. Settings → Breaks →
  *Kinds of exercise* turns off getting moving, strength, stretches or yoga.
- **Reminders to get up.** After a stretch at the machine (25 minutes by
  default, counted from keyboard and mouse in any program) a short break with
  one exercise, standing or seated, covers the window. It waits for a pause
  before it comes, and walking away for a break's length counts as one.
  Equipment you have and parts to go easy on are settings; exercises are dealt
  like a shuffled deck, so none repeats until all have come up, and one passed
  over with "another exercise" is not the first offered at the next break.
- **Phone and watch notifications through ntfy.** One topic for everything: a
  break starting and ending, an agent asking you something, and (optional) an
  agent finishing — the agent ones only while you are away from the computer.
  A band or watch that buzzes for the phone buzzes too.
- **Workspace presets.** Save a workspace's tabs, splits, pane names and docked
  file tree as a preset, with folders relative to the workspace, and load it
  into any other — or have every new workspace start with it.
- **New workspaces ask for their folder** and are named after it.
- **Workspace order** by name, size on disk, or how much you work in each
  (time-log hours with a half-life), beside manual. *Send to top* / *Send to
  bottom* pin a workspace in any order.
- **Find in a Claude conversation.** `Ctrl+F` in a Claude Code pane searches
  the whole conversation from its transcript — prompts, replies, compaction
  summaries — and shows each matching message in full. In any terminal, find
  now marks every match and counts them.
- **What bringing in would change.** After a fetch the git pane names the files
  the incoming saves change, warns about any you have changed too (unsaved or
  unsent), and says whether bringing in will go cleanly. The confirmation and
  the background fetch notification say the same.
- **Linux builds.** Each release has an AppImage and a `tar.gz` with an install
  script, built on GitHub.

### Changed

- **A markdown file opens rendered.** Opening a `.md` shows it as a
  document; the new **Edit** button in the tab switches to typing in it, and
  **Read** back. The workspace notes and untitled tabs still open ready to
  type, and a view chosen from the tab's menu is still remembered.

- **Starts in the theme's colours, and a little faster.** A light theme used
  to open dark for a moment at every start and every new window; windows now
  open in the theme's own colours. The app and window code is kept compiled
  between starts (Node's compile cache for the app, Chromium's code cache
  from the first run for each window), which saves part of the startup work.
- **A waiting workspace gets more insistent**: a slow fade at first, then a
  double blink after two minutes, and the whole row after ten.
- **Background fetches no longer hold up local work.** Saves, branch changes,
  undo and tags never wait; a fetch still queued is called off when you press a
  button; only send, bring in and peek wait for one already running.
- **Terminal and transcript restore** no longer overlap the previous screen when
  a full-screen program exits.

### Fixed

- **A file an agent shows you opens in the agent's own workspace.** It opened in
  whichever workspace was on screen. An agent in another workspace no longer
  switches you to it either, when what it shows already has a tab there.
- **`iaw open --pane git`** and the other pane names work. The command asked for a
  path instead.
- **Pictures open in the reader.** An image an agent showed you, or one opened
  from the list of files it wrote, gave "not a UTF-8 text file". It is now shown
  fitted to the tab; click it for full size. Opening the same picture again goes
  to the tab it already has and shows the file as it is now.
- On Linux and macOS the app could close by itself while shrinking a project's
  git history.
- **A reloaded window kept OpenCode's screen but not its mouse.** When a
  window reloaded (or recovered from a crash, or took a pane from another
  window), a pane still running OpenCode, vim or htop lost its mouse
  reporting, bracketed paste, focus events and application keys: clicks did
  nothing and a multi-line paste arrived as separate lines. The app now
  follows those modes as the program sets them and puts them back after the
  rebuilt screen. The session host does the same when the app restarts and
  the pane's output has run past the 2 MB it keeps (from the next time the
  host starts).
- **Claude turns that die on an API error.** A usage limit, an overload or a
  dropped connection ends a Claude turn without the usual "finished" hook, so
  the pane stayed "working". It now turns failed (red), and the notification
  carries the API's message. Set up Claude Code again in Settings to install
  the new hook.
- **WSL folders in the file tree.** Clicking a breadcrumb or Parent folder in a
  WSL folder (`\\wsl.localhost\Ubuntu\...`) dropped the leading `\\`, and the
  folder could not be read. Network paths now keep their root.
- **CSV with line breaks inside values.** A quoted value holding a line break
  (a chat export's message, say) is one cell again instead of breaking its row
  in pieces and shifting every column after it. Long values wrap, CRLF files
  save as CRLF, and rows past the 5,000 shown are no longer dropped on save.

## [1.3.0] — 2026-10-29

### Added

- **Space.** A pane per workspace that shows how much room the folder takes —
  on disk and, where it is compressed, uncompressed beside it — which of its
  folders the project's tools can rebuild (`node_modules`, a CMake `build`, a
  virtualenv …), and how big its git history is. From there you can get the
  room back: compress the project in place (APFS on macOS, `compact /exe:lzx`
  on Windows — files open and build exactly as before), delete the rebuildable
  folders, *park* a project (both), or shrink the history — compact it, keep
  the last N saves, squash it, or remove it — each destructive step behind a
  verified backup. A `.devpark` file lists folders that must never be
  touched. Sizes can be shown beside each workspace in the sidebar.
- **Folder sizes in the file tree.** The size column now fills in folders and
  the tree's root with their real totals, worked out in the background so a
  large folder never holds up the tree.
- **Open with.** Right-click any file in the tree, or an image in the images
  pane, and open it in a program you choose — GIMP, Inkscape, Krita, a hex
  editor, anything. The list is yours to set in Settings; nothing is guessed.
- **Drag in the file tree.** Drag files and folders onto a folder to move them
  there — several at once if they are selected, between two trees, onto the
  top row or the empty space to move them up. A closed folder opens if you
  hover on it. Undo puts them back. Files dragged in from Explorer are copied
  (Shift moves them).
- **Cut, copy and paste with Explorer.** On Windows the tree's Cut, Copy and
  Paste use the real clipboard, so a file copied in the tree pastes in
  Explorer and one copied in Explorer pastes in the tree.
- **Drag pictures out of the gallery** — onto a terminal, an editor, a folder
  in the file tree or another program.
- **A working indicator in the sidebar.** A small turning ring beside a
  workspace while something in it is at work: in the workspace's colour when
  an agent says it is working, grey when a command such as a build or a test
  run has been going for a couple of seconds. A folded parent shows it for
  what is inside it.
- **Background fetch.** Each project is fetched shortly after the app starts
  and when a git pane comes into view, quietly — never a password prompt — so
  work pushed from another machine shows up without asking. When a fetch
  brings new saves, a toast says how many and what they were called. A timed
  fetch can be turned on in Settings. Saves, sends and the other writes wait
  for a fetch already running in the same project rather than racing it.
- **JUCE presets and states** open in the editor as indented XML and are
  written back in their own compact binary form, so a one-line,
  three-megabyte plugin state is readable and editable. Very large files open
  without colouring so they still type quickly, and anything that is not text
  opens in the hex view instead of as an error.
- **Markdown** is drawn far more completely: tables with alignment, nested and
  loose lists, task lists inside lists, footnotes, reference links, nested
  emphasis, strikethrough, bare URLs, every kind of code block, unique heading
  anchors and in-page `#links`.
- **Reconnect a copied folder with git.** A project backed
  up or carried to another machine without its `.git` used to be a dead end —
  download it again, or `git init` a second history that the copy online
  refuses. The Git pane now offers *reconnect with git*:
  it brings the history back and links the branch, without changing a single
  file, so whatever differs shows up in Changes to keep or throw away. The
  address is filled in from `gh` when the folder is named like one of your
  repositories. If anything fails, the folder is left exactly as it was.
- **Rail.** `.rail` files open in the code view with colours made for the
  language: a function's card — `returns:`, `access:`, `requires:` … — sits on
  a faint band of its own so it reads as a label rather than code, `{…}` inside
  text is coloured as the code it is, words like `to` and `result` are keywords
  only where Rail says they are, and the symbols Rail refuses (`==`, `%`, `;` …)
  are marked as errors while you type.

### Changed

- **Clicking a folder in the file tree only selects it.** The ▸ arrow opens
  and closes it, as in Explorer, so picking a folder to drag or copy no longer
  rearranges the list under the pointer. Double-click still goes into it, and
  → and ← still open and close it.
- **Terminals on Windows use the newer console** that Windows Terminal ships,
  instead of the one built into Windows 10. Full-screen programs such as
  Claude Code now get dim text, mouse scrolling and clean redraws.
  `IAW_SYSTEM_CONPTY=1` goes back to the built-in one.
- **Fit in the images pane** now also enlarges a single image to fill the
  pane, not only shrinks it.

### Fixed

- **Snap to the top of the screen.** Dragging the window to the top edge
  maximises it, as it does for other windows; restoring returns it to where
  the drag began.
- **The transparent terminal background stays live.** Windows behind a
  transparent, maximised window stopped repainting, so what showed through
  was a frozen picture of them.
- **The gallery updates when files change** — added, deleted or edited images
  appear within a couple of seconds, and an image edited in another program
  is redrawn rather than shown from the cache.
- **The sidebar and tabs no longer miss clicks** while an agent is working.
  Every title change rebuilt them, several times a second per busy pane,
  which was slow and replaced the row under the pointer between press and
  release.
- **Another machine's work is noticed sooner.** Branches that were never
  pushed now count as unsent, a background workspace's warning no longer
  disappears between checks, and workspaces with an agent working are checked
  every time.
- **Packaging the app while it was running** could fail with `app.asar` in use:
  the file tree treated `.asar` archives as folders and held them open. They
  are now ordinary files, for sizes, copying and deleting alike.

- **Claude Code saves its conversations again.** When the app was restarted
  from inside a Claude Code session, every terminal it opened afterwards
  inherited that session's markers. A `claude` started there took itself for a
  helper of another session and saved nothing, so `/resume` showed only old
  conversations, in every project. New terminals now start without those
  markers. Your own Claude Code settings still pass through.

## [1.2.0] — 2026-10-07

### Added

- **New tab kinds.** The `+` button now opens a menu (Ctrl+T still makes a
  terminal straight away):
  - **Focus** — time spent per project, counted only while the workspace is on
    screen and the window has focus, with the `- [ ]` items of the project's
    `TODO.md` as a to-do list and a 25/5 pomodoro.
  - **Today** — the day across projects: time, commands, failures, commits.
    Opens scoped to this project, with a tick box to widen it.
  - **Canvas** — connected notes saved as Obsidian JSON Canvas `.canvas` files:
    groups, links, colours, search, canvases inside canvases, markdown text.
  - **Prompts** — every prompt you have sent Claude Code, searchable
    (`"phrase"`, `-word`, `project:`, `after:`, `before:`, `has:image`). Picking
    one types it into the terminal without sending it. Read from Claude Code's
    own transcripts; nothing leaves the machine.
- **Command history of its own.** `Ctrl+Alt+H`, or *Command history…* on a
  terminal's right-click. It survives the shell exiting, knows which pane and
  project each line came from, and shows how it went last time — *failed last
  time (exit 1), 2 of 7 runs*. Up/Down at a prompt walk it, and a small control
  in each terminal's corner picks *this terminal*, *this machine* or
  *everywhere*; the choice is kept per pane. Shift+Delete (or the ✕ on a row)
  forgets a command.
  - The **runbook** view inside it ranks this project's commands worst first:
    failing, then flaky, then most used.
  - **Everywhere** means your other machines too, when *Share the commands you
    run between machines* is on. Commands are stripped of obvious secrets and
    encrypted with a passphrase you set; off by default.
- **Relay warnings.** A ⚠ on a workspace when another of your machines has
  unpushed commits or uncommitted files in it — hover for which machine, branch
  and files. Only descriptions travel, never file contents. Uses the same
  *A folder your machines share* setting as shared token counts (renamed from
  *Share token counts between machines*).
- **Image notes.** Paste a screenshot, click or drag to pin numbered notes on
  it, and the terminal gets the path of a marked-up copy plus the notes as
  text — positions included — ready for an agent to read. From the tab's
  right-click, or on every pasted picture with *Pasting a picture opens the
  notes editor*.
- **Turn summary.** When a Claude agent finishes a turn, the pane's top-right
  corner shows the model, context used, files changed, tools run, time taken
  and an estimated cost. *Settings → Agents* turns it off.
- **Programs menu.** A workspace can own desktop programs: launch them, attach
  a running window, and have it leave the screen when you switch away — or sit
  over a chosen pane. macOS (needs Accessibility), Windows, and Linux on X11
  with `xdotool`.
- **Reader pane: PDFs, audio and video.** *Open PDF* opens a PDF in a tab of
  its own with the engine's viewer, streamed so a large drawing set costs no
  more than a note. *Play audio* / *Play video* do the same for common media
  files.
- **Git: sizes before you send.** Every changed file shows its size, warned
  above 50 MB and red above 100 MB — where GitHub stops taking them. Group
  totals, an *Order: name | size* toggle, the push size on the *send* button,
  and a progress bar with files, objects and rate.
  - **Stop** on a running push or fetch, which leaves everything as it was.
  - **On this machine only** in History lists the saves not yet pushed.
  - **Write a first message** drafts a commit message from the picked files,
    locally. Early days — edit what it gives you.
- **Screenplays.** `.fountain` files get their own editor mode with an
  *Outline* of scenes and characters and an *Insert* menu of screenplay
  elements.
- **Markdown:** checklists tick through to the file, ```` ```mermaid ````
  flowcharts render, and `[[wikilinks]]` link notes, with backlinks under each.
- **File tree:** arrow keys move around it (←/→ fold and unfold, Enter opens),
  dragging a row onto a folder moves it (with undo), and hidden files are drawn
  dimmer than the rest.
- **Dragging a file out of the app** hands other programs the file itself, so
  it can go into an upload or an email. *Dragging a file out of the app*
  chooses file, path, or auto.
- **Keep the machine awake while an agent works** — never, on mains power only
  (the default), or always. The screen can still sleep.
- **Memory settings** for long sessions: trim the scrollback of panes you are
  not looking at, release an idle agent's shell (it resumes on the next
  keypress), and draw with the processor instead of the graphics card.
- **Window transparency** is back in the theme editor — terminals only, or the
  whole app — along with an interface font, text size and UI scale.
- **Keyboard:** tabs and workspaces can be reached and moved between with the
  arrow keys, and F2 renames the focused one. Ctrl+scroll (Cmd on macOS) over
  the workspace list zooms it.
- **`iaw open`** lets an agent put a file, page or tab in front of you, and
  `iaw report-agent --progress` / `--failed` draw progress and a red dot on the
  tab.
- **Monitor:** this app's own processes, an optional crypto-prices block, GPU
  memory as a percentage, and drive health on hover (SMART on macOS).
- A dismiss ✕ on the *waiting for you* bar, untitled editor tabs that survive a
  restart, and a new app icon.

### Changed

- The *waiting for you* bar no longer covers the bottom of the terminal.
- One *Delete…* in the file tree's menu; Shift+Del skips the bin.
- Menus say *Show in Finder* / *Reveal in Explorer* / *Show in file manager*
  depending on the platform.
- On macOS, the app finds Homebrew `git` and `gh` when started from the Dock or
  Finder, so publishing to GitHub uses `gh` when it is installed.
- Resizing a split no longer reloads a browser pane beside it, and typing in a
  commit box or editor is no longer pulled back to the terminal by agent output.
- The `claude --resume` lines the app types itself are kept out of history.

### Fixed

- **Token counts were nearly double.** Each reply was counted once per content
  block; totals are recomputed on first launch.
- Pasting a screenshot works on macOS, Windows and Linux, and in an agent pane
  Ctrl+V is left to the agent.
- Up-arrow history could skip the oldest command or recall the wrong one.
- A Claude pane could stay *working* forever after Ctrl+C, and idle panes showed
  a false *waiting for you*.
- The machine could sleep during one long tool call.
- Quitting right after a change could lose it; window size and position no
  longer snap back.
- Closing a pane while it started left an invisible shell running.
- macOS system monitor: no duplicate or hidden volumes, no disk images, network
  figures with a VPN up, and Apple GPU temperature and power.
- Git search results in subfolders opened nothing on macOS and Linux.
- Stopping a push on Windows left git running.
- Emoji such as ⚠️ garbled lines in full-screen programs.
- Pane rename could get stuck and block terminal focus.

### Security

- **One pane acting on another now asks you.** Each pane has its own `iaw`
  token, and reading, typing into or answering another pane's agent shows
  *Allow one pane to act on another?*
- **Browser panes are deny-by-default:** no camera, microphone, location,
  clipboard reads, `file:` URLs, popups or external-protocol launches.
- **Git can't be made to run a repository's programs** when the app reads it:
  `core.fsmonitor` and external diff tools are off for the app's own git calls.
- **Network paths in documents aren't followed**, so a markdown file can't make
  Windows offer your credentials to a server.
- Sockets, tokens, scrollback and closed-pane transcripts are private to your
  user; the renderer is sandboxed; the packaged app ignores `NODE_OPTIONS` and
  `--inspect`.

## [1.1.0] — 2026-08-20

### Added

- A **token stats** tab, per workspace, from the tab strip's right-click, the
  workspace menu or the command palette. It shows what Claude Code has spent in
  that project, counted from the conversation transcripts it already writes on
  this machine. Nothing is sent anywhere to work it out.

  The middle of it is Anthropic's own price table, read back: base input, 5m
  cache writes, 1h cache writes, cache hits & refreshes, and output — each with
  its token count, its published rate per million, and what it came to. Token
  counts are measured; every cost is marked `(est.)`.

  There is deliberately no total-tokens figure. Base input and cache hits are
  priced ten times apart, so adding them together gives a number that is true
  and meaningless — it is why a project could appear to have spent two billion
  of something. The column that adds up is the money.

  Also on the tab: today, this week, the busiest day and when the project was
  last active; which models did the work; the individual conversations, newest
  first, so an expensive chat can be found while you can still do something
  about it; and every folder that counted towards the total, because a session
  started in a subfolder counts towards the workspace above it.
- If you work on the same project from more than one machine, point each at a
  shared folder (Settings → *Share token counts between machines*) and the tab
  adds them up, with a row per machine and when each last reported. Projects are
  matched by their git remote, so the same repository lines up even when it
  lives at a different path on each machine. Only totals are written — a few
  dozen numbers per project, never a conversation. Off until you name a folder.
- **A WSL workspace asks before it starts WSL.** Clicking one whose distribution
  is not running now puts the question first — "Start WSL?", naming the
  distribution the workspace runs in — instead of quietly booting the utility VM
  because you wanted to look at a folder. A distribution that is already running
  is not worth a dialog, so there isn't one.
- **Start and stop WSL from the workspace menu.** Right-click a WSL workspace and
  there is a `WSL · <distro>…` entry: whether it is running, start it, stop it,
  or stop every distribution at once. The reason it exists is memory — a running
  distribution holds its RAM until something stops it, and until now the only way
  to give that back was a terminal and `wsl --shutdown`.
- **A service-status link beside the Claude usage limits**, in the sidebar footer
  and in the top right of the monitor's `claude` block. The percentages answer
  "have I used my limit up"; the other reason Claude goes quiet is an incident at
  Anthropic, and that has one published answer. Offered even when the limits
  cannot be read, which is itself a moment to go and look.

### Changed

- **Show git branch** and **Show tab counts** have moved out of Settings and
  into the sidebar's own right-click, under *Sidebar shows*. What that list
  shows is decided while looking at it.

## 1.0.0

First public release.
