function draw() {
  const words = JSON.parse(document.querySelector("[data-copy]").textContent);
  for (const label of document.querySelectorAll("[data-copy-key]")) {
    const next = label.cloneNode(false);
    next.textContent = words[label.dataset.copyKey];
    label.replaceWith(next);
  }
}
draw();
document.querySelector("#redraw").addEventListener("click", draw);
// What the page's own script heard, in the controls' order on the page.
const heard = document.querySelector("#heard");
for (const [type, selector] of [
  ["click", "[data-copy-key]"],
  ["click", "#tab"],
  ["input", "#rain"],
  ["change", "#rain"],
])
  document.addEventListener(type, (e) => {
    const control = e.target.closest(selector);
    if (control) heard.textContent += `${control.id || control.dataset.copyKey}${control.checked ?? ""} `;
  });
// It writes in the text for a moment: the editor must not take that for typing.
for (const [type, sky] of [
  ["input", "Wet"],
  ["change", "Dry"],
])
  document.querySelector("#rain").addEventListener(type, () => (document.querySelector("#sky").firstChild.data = sky));
