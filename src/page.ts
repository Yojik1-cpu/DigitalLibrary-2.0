import { renderTemplate } from "./views.js";
import type { Role } from "./auth.js";

export type PageRoute = "catalog" | "my-requests" | "requests";

export function renderApplicationPage(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
  role: Role,
  activeRoute: PageRoute,
): string {
  const destination =
    role === "reader"
      ? { href: "/my-requests", label: "My requests", route: "my-requests" }
      : { href: "/requests", label: "Requests", route: "requests" };
  const navigation = [
    { href: "/", label: "Catalog", route: "catalog" },
    destination,
  ]
    .map(
      (item) =>
        `<a href="${item.href}"${item.route === activeRoute ? ' aria-current="page"' : ""}>${item.label}</a>`,
    )
    .join("");

  const navigationPlaceholder = "__APPLICATION_NAVIGATION__";
  const templateWithPlaceholder = template.replace(
    "{{navigation}}",
    navigationPlaceholder,
  );
  return renderTemplate(templateWithPlaceholder, values).replace(
    navigationPlaceholder,
    `${navigation}<form method="post" action="/logout" data-logout-form><button class="sign-out" type="submit">Sign out</button></form>`,
  );
}
