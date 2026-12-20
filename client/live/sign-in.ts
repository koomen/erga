/** Leave unsent work in this tab and keep its document address out of the sign-in tab. */
export function signInLink(keepOpen: boolean) {
  const link = document.createElement("a");
  link.textContent = "Sign in";
  if (keepOpen) {
    link.href = "/documents";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  } else {
    link.href = "/auth/sign-in";
    link.addEventListener("click", () => {
      link.href = `/auth/sign-in?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
    });
  }
  return link;
}
