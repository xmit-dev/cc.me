const sources = [
  {
    url: "/rooms/activity", hourly: "hours", daily: "days", retry: "Retry room stats",
    metrics: { active_rooms: "Active rooms", messages: "Room messages", events: "Room events" },
  },
  {
    url: "/outline/activity", hourly: "hours", daily: "days", retry: "Retry outline stats",
    metrics: { active_outlines: "Active outlines", new_outlines: "New outlines", outline_updates: "Outline updates" },
  },
  {
    url: "/stats", hourly: "hourly", daily: "daily", retry: "Retry stats",
    metrics: {
      redirects: "Redirects", inboxes: "Inboxes", inboxed_messages: "Inboxed",
      aliases: "Aliases", forwarded: "Forwarded", secrets: "Secrets",
      favicons: "Favicons", fonts: "Fonts", shots: "Shots",
    },
  },
];

const numbers = new Intl.NumberFormat();
const colors = getComputedStyle(document.documentElement);

function drawChart(canvas, values) {
  const peak = Math.max(0, ...values);
  const last = values.length - 1;
  const name = canvas.getAttribute("aria-label");
  const ctx = canvas.getContext("2d");
  let selected = -1;

  function paint() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    const pad = height / 12;
    const bottom = height - pad - 16;
    const x = i => pad + (width - 2 * pad) * i / Math.max(1, last);
    const y = value => bottom - (bottom - pad) * value / Math.max(1, peak);
    const color = colors.getPropertyValue("--a").trim();
    ctx.strokeStyle = color;
    ctx.lineWidth = height / 28;
    ctx.beginPath();
    values.forEach((value, i) => {
      if (i === 0) ctx.moveTo(x(i), y(value));
      else ctx.lineTo(x(i), y(value));
    });
    ctx.stroke();

    const label = selected < 0 ? "peak " + numbers.format(peak) : numbers.format(values[selected]);
    ctx.fillStyle = colors.getPropertyValue("--m").trim();
    ctx.font = "1em ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.fillText(label, width - pad, height - pad);
    canvas.setAttribute("aria-label", name + ", " + label);
    if (selected >= 0) {
      ctx.beginPath();
      ctx.arc(x(selected), y(values[selected]), height / 16, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  function select(index) {
    selected = Math.min(last, Math.max(-1, index));
    paint();
  }
  canvas.addEventListener("pointermove", event => {
    const { left, width, height } = canvas.getBoundingClientRect();
    const pad = height / 12;
    const fraction = (event.clientX - left - pad) / Math.max(1, width - 2 * pad);
    select(Math.max(0, Math.round(fraction * last)));
  });
  canvas.addEventListener("pointerleave", () => select(-1));
  canvas.addEventListener("blur", () => select(-1));
  canvas.addEventListener("keydown", event => {
    switch (event.key) {
      case "Home": select(0); break;
      case "End": select(last); break;
      case "ArrowLeft": select(selected < 0 ? last : Math.max(0, selected - 1)); break;
      case "ArrowRight": select(selected + 1); break;
      default: return;
    }
    event.preventDefault();
  });
  canvas.tabIndex = 0;
  new ResizeObserver(paint).observe(canvas);
  paint();
}

const charts = document.querySelector("#stats .charts");
const template = document.getElementById("stat-card");
function addCharts(source) {
  const cards = Object.entries(source.metrics).map(([metric, title]) => {
    const card = template.content.firstElementChild.cloneNode(true);
    card.querySelector("h3").textContent = title;
    const [hourly, daily] = card.querySelectorAll("canvas");
    hourly.id = "h-" + metric;
    daily.id = "d-" + metric;
    hourly.setAttribute("aria-label", title + " over 48 hours");
    daily.setAttribute("aria-label", title + " over 30 days");
    charts.append(card);
    return { metric, hourly, daily, card };
  });

  async function load() {
    try {
      const response = await fetch(source.url);
      if (!response.ok) throw new Error("Stats unavailable");
      const data = await response.json();
      for (const { metric, hourly, daily } of cards) {
        drawChart(hourly, data[source.hourly].map(bucket => bucket[metric]));
        drawChart(daily, data[source.daily].map(bucket => bucket[metric]));
      }
    } catch {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = source.retry;
      button.onclick = () => { button.remove(); load(); };
      cards[0].card.append(button);
    }
  }
  load();
}

const stats = document.getElementById("stats");
function openStats() {
  if (!stats.open) return;
  stats.removeEventListener("toggle", openStats);
  sources.forEach(addCharts);
}
stats.addEventListener("toggle", openStats);
openStats();
