const $ = id => document.getElementById(id);
const controls = [...document.querySelectorAll(".activity-controls button")];
const metrics = {
  active_rooms: ["active room", "active rooms", "Each room with an accepted event counts once per UTC day."],
  messages: ["message", "messages", "New encrypted text chat posts. Edits and deletions leave the original count intact."],
  events: ["event", "events", "Accepted signaling frames, text posts, edits, deletions, reaction changes, and history clears."],
};
const number = new Intl.NumberFormat();
const format = options => new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" });
const shortDate = format({ month: "short", day: "numeric" });
const longDate = format({ year: "numeric", month: "short", day: "numeric" });
const date = day => new Date(day * 86_400_000);
let metric = "active_rooms";
let days = [];
let selected = 29;
let today;
let since;

function reading(index) {
  const { day, counts } = days[index];
  const value = counts?.[metric];
  const count = value === undefined ? "Before tracking" : number.format(value) + " " + metrics[metric][value === 1 ? 0 : 1];
  const when = longDate.format(date(day)) + (day === today ? " · Today so far" : "");
  return { count, when };
}

function select(index) {
  selected = index;
  const bars = $("activity-bars").children;
  for (let i = 0; i < bars.length; i++) {
    bars[i].tabIndex = i === index ? 0 : -1;
    bars[i].classList.toggle("selected", i === index);
  }
  const { count, when } = reading(index);
  $("activity-value").textContent = count;
  $("activity-date").textContent = when;
}

function draw() {
  const max = Math.max(1, ...days.map(({ counts }) => counts?.[metric] ?? 0));
  $("activity-max").textContent = number.format(max);
  $("activity-description").textContent = metrics[metric][2] + (since >= days[0].day ? " Tracking began " + shortDate.format(date(since)) + "." : "");
  controls.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.metric === metric)));
  $("activity-bars").replaceChildren(...days.map(({ counts }, i) => {
    const bar = document.createElement("button");
    bar.type = "button";
    const { count, when } = reading(i);
    bar.setAttribute("aria-label", when + ", " + count);
    bar.classList.toggle("untracked", !counts);
    if (counts) bar.style.setProperty("--height", 100 * counts[metric] / max + "%");
    bar.onfocus = bar.onclick = () => select(i);
    bar.onpointerenter = e => { if (e.pointerType === "mouse") select(i); };
    bar.onkeydown = event => {
      const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: days.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      $("activity-bars").children[Math.max(0, Math.min(days.length - 1, next))].focus();
    };
    return bar;
  }));
  select(selected);
}

async function load() {
  $("activity-retry").hidden = true;
  $("activity-status").textContent = "Loading room activity…";
  try {
    const response = await fetch("/rooms/activity");
    if (!response.ok) throw new Error();
    const data = await response.json();
    today = data.today;
    since = data.since;
    if (since === null) {
      $("activity-status").textContent = "Waiting for the first room event.";
      return;
    }
    const byDay = new Map(data.days.map(row => [row.day, row]));
    days = Array.from({ length: 30 }, (_, i) => {
      const day = today - 29 + i;
      return { day, counts: byDay.get(day) };
    });
    $("activity-first").textContent = shortDate.format(date(days[0].day));
    $("activity-last").textContent = shortDate.format(date(today));
    draw();
    controls.forEach(button => { button.disabled = false; });
    $("activity-chart").hidden = false;
    $("activity-status").textContent = "";
  } catch {
    $("activity-status").textContent = "Room activity is unavailable.";
    $("activity-retry").hidden = false;
  }
}

controls.forEach(button => { button.onclick = () => { metric = button.dataset.metric; draw(); }; });
$("activity-retry").onclick = load;
load();
