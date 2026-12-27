//! The suite's scenario catalog.
//!
//! A scenario is a (prompt tokens, generation tokens) pair with a use case
//! attached — the shape `llama-bench` calls `pp`/`tg`. Context size is not a
//! separate axis: it is derived from what the scenario itself needs, so a
//! scenario can never fail to fit the context it runs in.
//!
//! Pure and I/O-free on purpose: the sizing and grouping logic is the part
//! most worth unit-testing in isolation, without a live Ollama server.
//!
//! **Mirrored in `apps/desktop/src/lib/scenarios.ts` (`SCENARIOS`)** for display
//! only — ids, token counts, and labels must stay in sync, and
//! `the_typescript_mirror_matches_this_catalog` below reads that file and fails
//! on drift.

/// Bump when the catalog's *structure* changes (scenarios added/removed,
/// context derivation, repeat policy) or the result calculation method changes.
pub const SUITE_ID: &str = "anchor-scenarios";
pub const SUITE_VERSION: u32 = 6;
/// Bump when a scenario's prompt *text* changes without changing its shape.
pub const PROMPT_CATALOG_VERSION: u32 = 2;
/// The scenario model rows quote and the app's quick measure runs. Mirrors
/// the frontend's `HEADLINE_SCENARIO` in `lib/scenarios.ts`.
pub const HEADLINE_SCENARIO: &str = "balanced";

/// Headroom over prompt + generation before rounding up to a power of two, so
/// a token-estimate that runs slightly long can't overflow the context.
const CTX_MARGIN: u32 = 64;

/// Rough bytes per token for the filler prose below. Only used to size the
/// padding — Ollama reports the real `prompt_eval_count`.
const CHARS_PER_TOKEN: usize = 4;

/// Repeats behind a scenario's median.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepeatsMode {
    /// 3 repeats everywhere.
    Thorough,
    /// 1 repeat for the long-generation scenarios (their output dominates the
    /// suite's wall-clock time), 3 for the rest.
    Fast,
}

/// Generation length at or above which `Fast` drops to a single repeat. Keyed
/// on the token count rather than a scenario id so a new scenario can't slip
/// past the policy.
const HEAVY_GEN_TOKENS: u32 = 1024;

pub struct Scenario {
    pub id: &'static str,
    /// What this shape is for, shown in the UI next to the numbers.
    pub label: &'static str,
    pub prompt_tokens: u32,
    pub gen_tokens: u32,
    /// The actual task. Padded out to `prompt_tokens` with filler when it is
    /// shorter than the budget.
    instruction: &'static str,
}

pub const CATALOG: [Scenario; 9] = [
    Scenario {
        id: "classify",
        label: "Classification, sentiment, keyword extraction",
        prompt_tokens: 768,
        gen_tokens: 32,
        instruction: "Classify the passage above as one of: technical, historical, or commercial. \
                      Then list the three keywords that best characterise it. Answer in one line.",
    },
    Scenario {
        id: "summarize",
        label: "Article summarization, contextual paragraphs",
        prompt_tokens: 1536,
        gen_tokens: 256,
        instruction: "Summarize the passage above in a single paragraph. Keep the central claims \
                      and drop the illustrative detail.",
    },
    Scenario {
        id: "expand",
        label: "Prompt expansion, explanation generation",
        prompt_tokens: 320,
        gen_tokens: 1280,
        instruction: "Using the passage above as background, write a thorough explanation of the \
                      subject for a reader encountering it for the first time. Work through a \
                      concrete example rather than staying abstract.",
    },
    Scenario {
        id: "creative",
        label: "Storytelling, short-prompt creative writing",
        prompt_tokens: 32,
        gen_tokens: 1536,
        instruction: "Write the opening scene of a story about a lighthouse keeper who finds a \
                      letter bearing no postmark, no sender, and tomorrow's date.",
    },
    Scenario {
        id: "balanced",
        label: "Balanced Q&A, content drafting, code generation",
        prompt_tokens: 896,
        gen_tokens: 1024,
        instruction: BALANCED_TASK,
    },
    Scenario {
        id: "rag",
        label: "Long-document Q&A, retrieval-augmented generation",
        prompt_tokens: 3584,
        gen_tokens: 320,
        instruction: "Answer using only the passage above: what changed, why it mattered, and what \
                      it displaced? Cite the sentences you relied on.",
    },
    Scenario {
        id: "draft",
        label: "Detailed replies, multi-paragraph sections",
        prompt_tokens: 1792,
        gen_tokens: 640,
        instruction: "Draft a detailed reply to a colleague who sent the passage above, covering \
                      what you agree with, what you would push back on, and what you would do next.",
    },
    Scenario {
        id: "reasoning",
        label: "Chain-of-thought, long-form reasoning",
        prompt_tokens: 1536,
        gen_tokens: 2560,
        instruction: "Reason step by step about the passage above: identify the causal chain it \
                      describes, test each link against the evidence given, and state where the \
                      argument is weakest before giving your conclusion.",
    },
    Scenario {
        id: "codegen",
        label: "Code generation, functions and test authoring",
        prompt_tokens: 1024,
        gen_tokens: 1536,
        instruction: CODEGEN_TASK,
    },
];

/// Both tasks are self-contained and fill their token budget with real material,
/// so [`Scenario::text`] adds no filler in front of them.
const BALANCED_TASK: &str = r#"A town library runs a small service that emails people before their books are due. These are the maintainer's notes on how it works.

Every night at 02:00 the service reads the loans table. Each loan has a borrower, a title, a due date and a count of renewals. A loan can be renewed twice. After the second renewal the book has to come back to the desk, even if nobody else is waiting for it. A reservation by another reader blocks renewal at once, whatever the count says.

The service sends at most one email per borrower per night. If someone has four books due, the email lists all four, with the earliest due date first. The first reminder goes out three days before the due date, the second on the morning the book is due, and a third a week after that. After the third reminder the service stops, and a member of staff phones the borrower instead. Fines are not mentioned in any email, because the library dropped them two years ago and people still worry about them.

Closed days matter. The library is shut on Sundays and on public holidays, and a book can't be due on a day when nobody can return it. When a due date lands on a closed day, the service moves it forward to the next open day, and it does this before it works out when to send reminders. The list of holidays is a text file that staff edit by hand each January. Last year somebody forgot, so on New Year's Day forty people were told to return their books to a locked building.

Email addresses go stale. When a message bounces, the service marks the address as bad and prints a letter for the front desk to post. It doesn't try the address again until the borrower confirms it in person. About one letter in ten comes back as well, and those accounts are paused until the reader next visits.

The service keeps a log with one line per borrower per night: who was written to, which loans were listed, and which reminder it was. Before it sends anything, it checks the log for that night. This makes it safe to run twice, which happens whenever the machine restarts during the job. The log is kept for ninety days and then deleted, since it shows what people have been reading.

Reservations use the same nightly job. When a reserved book comes back, the next reader in line gets an email and has five open days to collect it. If they don't come, the book goes to the reader after them, and a book with no readers left in line returns to the shelf.

Two changes are planned. Readers have asked for text messages as well as email, and staff would like to choose how many days ahead the first reminder is sent, because three days is too short for people who only visit at weekends.

Please do all three of these tasks, in order, using the notes.

1. Answer these questions in two or three sentences each. Why does the service move the due date before it plans the reminders, and what would go wrong if it did this afterwards? Why is it safe to run the job twice in one night? What should happen to a borrower whose email has bounced and whose letter has also come back?

2. Write a help page of about 250 words for new members of staff, titled "How reminders work". Cover when each reminder is sent, what happens on closed days, and what staff have to do by hand. Use short paragraphs and plain words.

3. Write a Python function named reminder_dates(due, closed_days) that returns the three dates on which reminders are sent for one loan. Move the due date to the next open day first, treating every Sunday as closed. Add type hints and a docstring, then show one worked example with its result and explain it in a few sentences."#;

const CODEGEN_TASK: &str = r#"Write a Python module that works out when a shared meeting room is free. The full specification follows.

Background

An office has one meeting room and a booking list that people fill in by hand. Bookings overlap, arrive in any order, and are sometimes entered twice. The front desk wants to ask one thing: on a given day, when could a meeting of a certain length take place?

Function

    free_slots(bookings, day_start, day_end, minutes, buffer=0)

Times are whole minutes since midnight, so 9:00 is 540 and 17:30 is 1050. Each booking is a pair (start, end). The start is included and the end is not, so a booking of (540, 600) leaves the room free again from 600.

The function returns a list of pairs (start, end), sorted by start. Each pair is a stretch of time that lies inside the working day, touches no booking, and is at least the requested number of minutes long. Return each stretch at its full length, not cut into pieces of the requested size.

Rules

1. Sort the bookings before using them, and do not change the list the caller passed in.
2. Treat bookings that overlap or touch as one block. For example, (540, 600) and (600, 630) become (540, 630).
3. Ignore a booking whose start and end are equal. It takes up no time.
4. Raise ValueError when a booking ends before it starts, and include that booking in the message so the front desk can find it.
5. Clip bookings to the working day. A booking of (480, 560) on a day that starts at 540 only blocks 540 to 560, and a booking that lies entirely outside the working day blocks nothing.
6. The buffer is the number of minutes to keep clear before and after every booking, for tidying up. Apply it before merging blocks and before clipping. The working day itself needs no buffer at either end.
7. Raise ValueError when minutes is less than 1, when buffer is negative, or when day_end is not later than day_start.
8. An empty booking list gives one slot covering the whole day, provided the day is long enough. If nothing fits, return an empty list rather than None.

Examples

    free_slots([(600, 660), (540, 570)], 540, 1020, 30)
    returns [(570, 600), (660, 1020)]

    free_slots([(600, 660), (540, 570)], 540, 1020, 45)
    returns [(660, 1020)]

    free_slots([(600, 660)], 540, 1020, 30, buffer=15)
    returns [(540, 585), (675, 1020)]

    free_slots([(500, 1100)], 540, 1020, 15)
    returns []

In the third example the buffer blocks 585 to 675, which is fifteen minutes on each side of the booking. In the last one the booking starts before the working day and ends after it, so nothing is left once it has been clipped. The first two differ only in the length asked for: the gap from 570 to 600 is long enough for thirty minutes but not for forty-five.

Performance

The desk may load a whole year of old bookings by mistake, so the work should grow with the cost of sorting the list, not with the square of its length. Do not step through the day minute by minute. Use only the standard library.

What to hand in

Give the answer in this order:

1. The free_slots function, with type hints on every argument and on the return value. Its docstring should explain the units, the half-open intervals, the errors it raises, and one short example. Move the merging step into a helper function with its own docstring.
2. A second function, format_slots(slots), that turns the result into text for the front desk, with one slot per line in the form "09:30 to 10:00 (30 minutes)". Hours always have two digits. For an empty list it returns "No free time".
3. Unit tests written with unittest. Cover each of the four examples, plus these edge cases: touching bookings, duplicate bookings, a booking that starts before the day does, a zero-length booking, a buffer that joins two bookings into one block, and every condition that raises ValueError. Give each test a name that says what it checks.
4. A closing note of one paragraph on how the running time grows with the number of bookings, and which part of the code decides it.

Write complete code that runs as it is. Do not leave out parts or put placeholders in their place."#;

const _: () = assert!(BALANCED_TASK.len() >= 896 * CHARS_PER_TOKEN && CODEGEN_TASK.len() >= 1024 * CHARS_PER_TOKEN);

/// Neutral filler. Deliberately dull and self-contained: it pads a prompt to a
/// target length without steering the model toward a longer or shorter answer.
pub(crate) const FILLER: &str = "The history of the printing press begins with the observation that movable \
    type could reproduce a page far faster than a scribe copying it by hand, and that a single set \
    of cast letters could be rearranged indefinitely rather than carved anew for every new text. ";

impl Scenario {
    /// Context to load with: enough for the prompt, the capped output, and a
    /// margin — rounded up to a power of two so scenarios share context tiers
    /// and the model reloads a handful of times, not once per scenario.
    pub fn num_ctx(&self) -> u32 {
        (self.prompt_tokens + self.gen_tokens + CTX_MARGIN).next_power_of_two()
    }

    /// The prompt text: filler padded to `prompt_tokens`, then the instruction,
    /// so the model has to attend to the padding rather than echo its tail.
    /// An instruction already at budget is used unpadded.
    pub fn text(&self) -> String {
        let budget = self.prompt_tokens as usize * CHARS_PER_TOKEN;
        let Some(pad) = budget.checked_sub(self.instruction.len() + 2) else {
            return self.instruction.to_string();
        };
        // FILLER is ASCII, so truncating on a byte index is char-safe.
        let mut text = FILLER.repeat(pad / FILLER.len() + 1);
        text.truncate(pad);
        text.push_str("\n\n");
        text.push_str(self.instruction);
        text
    }

    /// The prompt for one attempt. The number comes first because a prompt cache
    /// reuses everything up to the first difference, which would skip the prefill.
    pub fn numbered_text(&self, attempt: usize) -> String {
        format!("Request {attempt}.\n\n{}", self.text())
    }
}

/// Scenarios grouped by context size, ascending, so the suite reloads the model
/// once per distinct context rather than once per scenario — Ollama reloads on
/// a `num_ctx` change, not on a prompt change.
pub fn grouped_by_ctx() -> Vec<(u32, Vec<&'static Scenario>)> {
    let mut groups: Vec<(u32, Vec<&'static Scenario>)> = Vec::new();
    let mut sorted: Vec<&'static Scenario> = CATALOG.iter().collect();
    sorted.sort_by_key(|s| (s.num_ctx(), s.gen_tokens));
    for scenario in sorted {
        let ctx = scenario.num_ctx();
        match groups.last_mut() {
            Some((c, group)) if *c == ctx => group.push(scenario),
            _ => groups.push((ctx, vec![scenario])),
        }
    }
    groups
}

/// Repeats for one scenario under the chosen mode.
pub fn repeats_for(scenario: &Scenario, mode: RepeatsMode) -> u32 {
    match mode {
        RepeatsMode::Fast if scenario.gen_tokens >= HEAVY_GEN_TOKENS => 1,
        _ => 3,
    }
}
