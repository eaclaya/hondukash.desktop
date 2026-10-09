# Harness notes (not findings)

- `form_input` on this app's React-controlled inputs sets `.value` without driving
  React's synthetic `onChange`: the client search box kept its text but ran no search,
  and the dropdown closed. Click the field and use keyboard `type` instead. All
  searches in this run are typed.
- The client picker button toggles; calling it twice closes the panel. Re-`find` the
  search box after reopening — refs go stale.
