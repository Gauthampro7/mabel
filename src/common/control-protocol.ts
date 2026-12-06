export const OBJECT_PATH = '/io/github/mabel/Renderer1';
export const INTERFACE_NAME = 'io.github.mabel.Renderer1';

export type FailureCode = 'gst-error' | 'missing-gtk4paintablesink';

/**
 * One renderer output: monitor index, video URI and start position in ns (-1 = from the start). SetOutputs always
 * carries the whole list: a monitor that is not listed has no window.
 */
export type OutputSpec = [monitor: number, uri: string, startNs: number];

export const INTERFACE_XML = `
<node>
  <interface name="${INTERFACE_NAME}">
    <method name="SetOutputs"><arg type="a(isx)" name="outputs" direction="in"/></method>
    <method name="SetFitMode"><arg type="s" name="mode" direction="in"/></method>
    <method name="SeekStart"><arg type="i" name="monitor" direction="in"/></method>
    <method name="SetPlaying">
      <arg type="i" name="monitor" direction="in"/>
      <arg type="b" name="playing" direction="in"/>
    </method>
    <method name="SetSound">
      <arg type="i" name="monitor" direction="in"/>
      <arg type="d" name="volume" direction="in"/>
    </method>
    <method name="SetMuted"><arg type="b" name="muted" direction="in"/></method>
    <method name="SetOffload"><arg type="b" name="enabled" direction="in"/></method>
    <method name="SetAscii">
      <arg type="b" name="enabled" direction="in"/>
      <arg type="i" name="cellPx" direction="in"/>
      <arg type="i" name="glow" direction="in"/>
      <arg type="b" name="darkCharacters" direction="in"/>
    </method>
    <method name="Quit"/>
    <signal name="Ready"/>
    <signal name="Decoder">
      <arg type="i" name="monitor"/>
      <arg type="s" name="factory"/>
      <arg type="b" name="hardware"/>
    </signal>
    <signal name="AudioTrack">
      <arg type="i" name="monitor"/>
      <arg type="b" name="present"/>
    </signal>
    <signal name="OutputFailed">
      <arg type="i" name="monitor"/>
      <arg type="s" name="message"/>
    </signal>
    <signal name="EffectFailed">
      <arg type="i" name="monitor"/>
      <arg type="s" name="message"/>
    </signal>
    <signal name="Position">
      <arg type="i" name="monitor"/>
      <arg type="x" name="ns"/>
    </signal>
    <signal name="Failed">
      <arg type="s" name="code"/>
      <arg type="s" name="message"/>
    </signal>
  </interface>
</node>`;
