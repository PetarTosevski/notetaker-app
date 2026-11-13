import type { SummaryProfile } from "./summarizer.js";

/** Work meetings: decisions, actions, open questions. */
export const meetingProfile: SummaryProfile = {
  id: "meeting",
  title: "Meeting",
  instructions:
    "This is a work meeting: people in the room (channel mic) and possibly remote callers (channel system). " +
    "Keep notes a participant could act on after the meeting. Be concrete: names, numbers, dates, owners.",
  sections: [
    { key: "topics", title: "Topics discussed", description: "Each subject discussed, with the gist of what was said." },
    { key: "decisions", title: "Decisions", description: "Things that were agreed or decided, and who decided." },
    {
      key: "action-items",
      title: "Action items",
      description: "Tasks someone committed to, as 'Owner: task (due date)' when owner or date are known.",
    },
    { key: "open-questions", title: "Open questions", description: "Questions raised but not answered, and unresolved disagreements." },
  ],
  overviewHint: "Three to six sentences: the purpose of the meeting, what was decided, and what happens next.",
};

/** Tabletop RPG sessions (dualityheart's ttrpg-session profile). */
export const ttrpgSessionProfile: SummaryProfile = {
  id: "ttrpg-session",
  title: "TTRPG session",
  instructions:
    "This is a tabletop role-playing game session (e.g. Daggerheart): a game master and players at a table or on a call. " +
    "Separate in-character events from table talk; ignore rules discussion and off-topic chatter unless it changes the story. " +
    "Use character names when they are said.",
  sections: [
    { key: "scenes", title: "Scenes", description: "What happened, scene by scene, in story order." },
    { key: "npcs", title: "NPCs met", description: "Non-player characters met or mentioned: name, who they are, how the party left things." },
    { key: "locations", title: "Locations", description: "Places visited or learned about, with one line of detail." },
    { key: "loot", title: "Loot and items", description: "Items, gold and rewards gained, lost or given, and who holds them." },
    { key: "combat", title: "Combat", description: "Fights: who fought, notable moments, and the outcome." },
    { key: "threads", title: "Open plot threads", description: "Mysteries, hooks and promises the story left open." },
    { key: "decisions", title: "Player decisions", description: "Important choices the players made and their consequences so far." },
    { key: "quotes", title: "Memorable quotes", description: "Short, verbatim lines worth remembering, with who said them." },
  ],
  overviewHint: "A short 'previously on' recap, four to eight sentences, in story order, that the GM could read at the next session.",
};

export const builtInProfiles: readonly SummaryProfile[] = [meetingProfile, ttrpgSessionProfile];
