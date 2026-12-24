# Slots Save Bridge

Improve Syncthing interop with Slot-for-Android's counterintuitive save organization.

> [!CAUTION]
> Warning: the code in this repo is AI slop through and through. I'm publishing this for my own personal usage, and do not intend for it to be a general purpose solution for others. Use/fork/etc. at your own risk.

## Overview

This is a small tool intended to support save file syncing between handheld gaming devices. Notably, the tool reconciles save data that is organized per-platform (standard convention supported by many emulators and frontends), and the otherwise incompatible per-core organization that is enforced by [Slot-for-Android](https://github.com/Baggio94/slot-for-android).

## Usage

`slots-save-bridge` is intended to be used alongside Syncthing on a central save storage server. The tool is less suited for Syncthing setups that lack a central, always-on storage server.
