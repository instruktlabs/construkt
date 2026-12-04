# Security

To report a vulnerability, use **Report a vulnerability** on this repository's
Security tab, which reaches the maintainers privately. Please do not open a
public issue for it.

construkt runs with the user's own permissions. It contacts only the hosts and
storage in its config and what an agent asks `discover` or a user asks `construkt probe` to test,
over the user's own ssh and rclone; it stores no credentials. Reports about any
way past those limits are especially welcome.
