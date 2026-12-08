let groupPickerInvoker = null;

document.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const closeButton = target.closest("[data-group-picker-close]");
  if (closeButton) {
    document.getElementById("group-picker-dialog")?.close();
    return;
  }

  const membershipButton = target.closest("[data-group-membership-action]");
  if (membershipButton instanceof HTMLButtonElement) {
    const dialog = membershipButton.closest("dialog");
    const feedback = dialog?.querySelector("[data-group-picker-feedback]");
    const csrf = dialog?.querySelector('input[name="_csrf"]');
    const isMember = membershipButton.getAttribute("aria-pressed") === "true";
    const url = isMember
      ? membershipButton.dataset.removeUrl
      : membershipButton.dataset.addUrl;
    if (!dialog || !(csrf instanceof HTMLInputElement) || !url) return;

    membershipButton.disabled = true;
    if (feedback) {
      feedback.removeAttribute("role");
      feedback.textContent = "";
    }
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "X-CSRF-Token": csrf.value,
        },
        credentials: "same-origin",
      });
      if (!response.ok) {
        throw new Error(
          response.status === 403
            ? "Нет доступа к этой группе."
            : "Не удалось изменить состав группы.",
        );
      }
      const result = await response.json();
      if (typeof result.member !== "boolean") {
        throw new Error("Сервер не подтвердил состав группы.");
      }
      const row = membershipButton.closest("[data-group-picker-item]");
      const status = row?.querySelector("[data-group-membership-status]");
      membershipButton.setAttribute("aria-pressed", String(result.member));
      membershipButton.classList.toggle("is-member", result.member);
      membershipButton.textContent = result.member ? "Убрать" : "Добавить";
      if (status) {
        status.textContent = result.member
          ? "✓ Книга в группе"
          : "Книги пока нет";
      }
      if (feedback) {
        feedback.setAttribute("role", "status");
        feedback.textContent = result.member
          ? "Книга добавлена в группу."
          : "Книга убрана из группы.";
      }
    } catch (error) {
      if (feedback) {
        feedback.setAttribute("role", "alert");
        feedback.textContent =
          error instanceof Error
            ? error.message
            : "Не удалось изменить состав группы.";
      }
    } finally {
      membershipButton.disabled = false;
    }
    return;
  }

  const pickerTrigger = target.closest("[data-group-picker-book]");
  if (!(pickerTrigger instanceof HTMLButtonElement)) return;

  const dialog = document.getElementById("group-picker-dialog");
  const content = dialog?.querySelector("[data-group-picker-content]");
  if (!(dialog instanceof HTMLDialogElement) || !content) return;
  const bookId = pickerTrigger.dataset.groupPickerBook;
  if (!bookId || !/^\d+$/.test(bookId)) return;

  groupPickerInvoker = pickerTrigger;
  content.textContent = "Загружаем ваши группы…";
  dialog.showModal();
  try {
    const response = await fetch(
      `/my-groups/picker/${encodeURIComponent(bookId)}`,
      { credentials: "same-origin" },
    );
    if (!response.ok) {
      throw new Error(
        response.status === 403
          ? "Управление группами доступно читателям."
          : "Не удалось загрузить список групп.",
      );
    }
    content.innerHTML = await response.text();
    dialog.querySelector("#group-picker-title")?.focus();
  } catch (error) {
    const message = document.createElement("p");
    message.setAttribute("role", "alert");
    message.textContent =
      error instanceof Error
        ? error.message
        : "Не удалось загрузить список групп.";
    const close = document.createElement("button");
    close.type = "button";
    close.dataset.groupPickerClose = "";
    close.textContent = "Закрыть";
    content.replaceChildren(message, close);
    close.focus();
  }
});

document.addEventListener("close", (event) => {
  if (event.target !== document.getElementById("group-picker-dialog")) return;
  if (groupPickerInvoker instanceof HTMLButtonElement && groupPickerInvoker.isConnected) {
    groupPickerInvoker.focus();
  }
  groupPickerInvoker = null;
}, true);

document.addEventListener("submit", async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;

  if (form.matches("[data-confirm]") && !window.confirm(form.dataset.confirm ?? "")) {
    event.preventDefault();
    return;
  }

  if (form.matches("[data-login-form]")) {
    event.preventDefault();
    const errorMessage = form.querySelector("[data-login-error]");
    const submitButton = form.querySelector('button[type="submit"]');
    if (!(submitButton instanceof HTMLButtonElement)) return;
    submitButton.disabled = true;
    if (errorMessage) {
      errorMessage.hidden = true;
      errorMessage.textContent = "";
    }

    try {
      const response = await fetch(form.action, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
        credentials: "same-origin",
      });
      const result = await response.json();
      if (!response.ok || !result.user) {
        throw new Error(
          response.status === 401
            ? "Неверный логин или пароль."
            : result.error || "Не удалось войти в библиотеку.",
        );
      }
      window.location.assign(result.user.role === "librarian" ? "/requests" : "/");
    } catch (error) {
      if (errorMessage) {
        errorMessage.textContent =
          error instanceof Error ? error.message : "Не удалось войти в библиотеку.";
        errorMessage.hidden = false;
      }
      submitButton.disabled = false;
    }
  }

  if (form.matches("[data-logout-form]")) {
    event.preventDefault();
    try {
      const response = await fetch(form.action, {
        method: "POST",
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error("Unable to sign out.");
      window.location.assign("/login");
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Не удалось выйти.");
    }
  }
});
