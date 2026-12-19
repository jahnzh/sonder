# Keep the Android beta independent of the stable app

The owner needs to test upcoming Android changes without replacing the working app or its data. Sonder Beta has a separate application ID and a durable test signing identity, independent of the stable app and its release key. This lets both apps coexist and lets later beta builds update in place without changing stable.

The beta key must be kept and backed up separately. Losing it prevents an in-place beta update and requires an explicit recovery decision; it must never be silently replaced by the stable key or a newly generated one.
