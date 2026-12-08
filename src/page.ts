import { renderTemplate } from "./views.js";
import type { Role } from "./auth.js";

export type PageRoute =
  | "catalog"
  | "my-groups"
  | "my-bookmarks"
  | "my-requests"
  | "requests"
  | "my-library"
  | "book-management";

export function renderApplicationPage(
  template: string,
  values: Readonly<Record<string, string | undefined>>,
  role: Role,
  activeRoute: PageRoute,
): string {
  const destinations =
    role === "reader"
      ? [
          { href: "/my-groups", label: "Мои группы", route: "my-groups" },
          { href: "/my-bookmarks", label: "Мои закладки", route: "my-bookmarks" },
          { href: "/my-requests", label: "Мои заявки", route: "my-requests" },
          { href: "/my-library", label: "Моя полка", route: "my-library" },
        ]
      : [
          { href: "/requests", label: "Заявки", route: "requests" },
          {
            href: "/manage-books",
            label: "Управление книгами",
            route: "book-management",
          },
        ];
  const navigation = [
    { href: "/", label: "Каталог", route: "catalog" },
    ...destinations,
  ]
    .map(
      (item) =>
        `<a href="${item.href}"${item.route === activeRoute ? ' aria-current="page"' : ""}>${item.label}</a>`,
    )
    .join("");

  const navigationPlaceholder = "__APPLICATION_NAVIGATION__";
  const accountPlaceholder = "__APPLICATION_ACCOUNT__";
  const templateWithPlaceholder = template.replace(
    "{{navigation}}",
    navigationPlaceholder,
  ).replace("{{account}}", accountPlaceholder);
  return renderTemplate(templateWithPlaceholder, values).replace(
    navigationPlaceholder,
    navigation,
  ).replace(
    accountPlaceholder,
    `<div class="account"><span class="role-label">${role === "reader" ? "Читатель" : "Библиотекарь"}</span><span class="avatar" aria-hidden="true">${role === "reader" ? "Ч" : "Б"}</span><form method="post" action="/logout" data-logout-form><button class="sign-out" type="submit">Выйти</button></form></div>`,
  );
}
