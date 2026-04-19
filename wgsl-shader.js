// RESPONSIBILITY: WGSL module assembly — builds the full GPU shader source from user body code
// INPUTS:  user shader body string (fn effect or fn transition)
// OUTPUTS: complete WGSL source string ready for device.createShaderModule()

// ─────────────────────────────────────────────
// Shared WGSL blocks injected into every module
// ─────────────────────────────────────────────
const UNIFORM_STRUCT = `
struct Uniforms {
    resolution: vec2f,
    time: f32,
    progress: f32,
    intensity: f32,
    decay: f32,
    mouse: vec2f,
    params: array<vec4f, 4>,
};
`;

const PARAM_HELPER = `
fn get_param(index: u32) -> f32 {
    let group = index / 4u;
    let lane  = index % 4u;
    let v = u.params[group];
    switch lane {
        case 0u: { return v.x; }
        case 1u: { return v.y; }
        case 2u: { return v.z; }
        default: { return v.w; }
    }
}
`;

const VERTEX_SHADER = `
struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32) -> VertexOutput {
    var positions = array<vec2f, 6>(
        vec2f(-1.0, -1.0),
        vec2f( 1.0, -1.0),
        vec2f(-1.0,  1.0),
        vec2f(-1.0,  1.0),
        vec2f( 1.0, -1.0),
        vec2f( 1.0,  1.0),
    );
    let pos = positions[vertex_index];
    var out: VertexOutput;
    out.position = vec4f(pos, 0.0, 1.0);
    out.uv = vec2f(pos.x * 0.5 + 0.5, 1.0 - (pos.y * 0.5 + 0.5));
    return out;
}
`;

// ─────────────────────────────────────────────
// buildEffectModule — wraps user fn effect() body into a complete WGSL module
// shaderBody: string → complete WGSL source: string
// ─────────────────────────────────────────────
function buildEffectModule(shaderBody) {
  return `// ═══ AUTO-GENERATED EFFECT MODULE ═══
${UNIFORM_STRUCT}

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var input_tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

${PARAM_HELPER}

fn sample_input(uv: vec2f) -> vec4f {
    return textureSample(input_tex, samp, uv);
}

${shaderBody}

// ═══ Vertex shader ═══
${VERTEX_SHADER}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    return effect(in.uv);
}
`;
}

// ─────────────────────────────────────────────
// buildTransitionModule — wraps user fn transition() body into a complete WGSL module
// shaderBody: string → complete WGSL source: string
// ─────────────────────────────────────────────
function buildTransitionModule(shaderBody) {
  return `// ═══ AUTO-GENERATED TRANSITION MODULE ═══
${UNIFORM_STRUCT}

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var from_tex: texture_2d<f32>;
@group(0) @binding(2) var to_tex: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

${PARAM_HELPER}

fn get_from_color(uv: vec2f) -> vec4f {
    return textureSample(from_tex, samp, uv);
}

fn get_to_color(uv: vec2f) -> vec4f {
    return textureSample(to_tex, samp, uv);
}

${shaderBody}

// ═══ Vertex shader ═══
${VERTEX_SHADER}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
    return transition(in.uv);
}
`;
}
