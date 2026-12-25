package io.syncmesh.phone

import expo.modules.kotlin.exception.CodedException

/** The codes are the ones the Swift uses, so JavaScript reads one list (`Errors.swift`). */
class UnsupportedException(what: String) :
  CodedException("ERR_P2P_UNSUPPORTED", "this device cannot speak $what", null)

class PeerUnknownException(id: String) :
  CodedException("ERR_P2P_PEER_UNKNOWN", "no peer is currently reported as $id", null)

class PeerUnreachableException(why: String) :
  CodedException("ERR_P2P_PEER_UNREACHABLE", "no path could be opened: $why", null)

class PathUnknownException(handle: String) :
  CodedException("ERR_P2P_PATH_UNKNOWN", "there is no open path called $handle", null)

class PathClosedException(handle: String) :
  CodedException("ERR_P2P_PATH_CLOSED", "the path $handle is closed", null)

class WriteFailedException(why: String) :
  CodedException("ERR_P2P_WRITE_FAILED", "the bytes did not leave: $why", null)

class InvalidArgumentException(why: String) :
  CodedException("ERR_P2P_INVALID_ARGUMENT", why, null)

class RadioFailedException(why: String) :
  CodedException("ERR_P2P_LISTENER_FAILED", "the radio would not start: $why", null)
