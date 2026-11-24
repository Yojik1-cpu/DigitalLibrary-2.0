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
        throw new Error(result.error || "Unable to sign in.");
      }
      window.location.assign(result.user.role === "librarian" ? "/requests" : "/");
    } catch (error) {
      if (errorMessage) {
        errorMessage.textContent =
          error instanceof Error ? error.message : "Unable to sign in.";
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
      window.alert(error instanceof Error ? error.message : "Unable to sign out.");
    }
  }
});
