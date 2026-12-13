function draw() {
  const label = document.querySelector("[data-copy-key]");
  const next = label.cloneNode(false);
  next.textContent = JSON.parse(document.querySelector("[data-copy]").textContent)[label.dataset.copyKey];
  label.replaceWith(next);
}
draw();
document.querySelector("#redraw").addEventListener("click", draw);
