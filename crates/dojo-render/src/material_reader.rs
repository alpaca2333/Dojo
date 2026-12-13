//! A .dmat is a standalone asset. Delegate glTF PBR semantics to the same loader used
//! for GLBs, but supply a single material and its own project-relative image table.
use crate::{lfp_style::LfpStyleExtension, LfpStyleMaterial};
use bevy::{
    asset::{
        io::{Reader, VecReader},
        AssetLoader, LoadContext,
    },
    gltf::{Gltf, GltfMaterial},
    pbr::gltf::standard_material_from_gltf_material,
    prelude::*,
};
use dojo_schema::surface::SurfaceMaterialDoc;
use serde_json::json;
use std::io;

#[cfg(test)]
mod tests;

#[derive(Default, TypePath)]
pub struct MaterialLoader;

fn gltf_document(doc: &SurfaceMaterialDoc) -> serde_json::Value {
    let mut textures = Vec::new();
    let mut samplers = Vec::new();
    let mut images = Vec::new();
    for (index, texture) in doc.textures.iter().enumerate() {
        let mut entry = json!({"source": index});
        if let Some(sampler) = &texture.sampler {
            entry["sampler"] = samplers.len().into();
            samplers.push(sampler);
        }
        textures.push(entry);
        images.push(json!({"uri": texture.path.replace('%', "%25")}));
    }
    json!({"asset":{"version":"2.0"}, "materials":[doc.material], "textures":textures, "samplers":samplers, "images":images})
}

impl AssetLoader for MaterialLoader {
    type Asset = LfpStyleMaterial;
    type Settings = ();
    type Error = io::Error;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        ctx: &mut LoadContext<'_>,
    ) -> io::Result<Self::Asset> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let doc: SurfaceMaterialDoc = serde_json::from_slice(&bytes)?;
        doc.validate().map_err(io::Error::other)?;
        let mut source = VecReader::new(serde_json::to_vec(&gltf_document(&doc))?);
        // A virtual file at the asset root makes every URI relative to assets/, not to
        // the directory of the consuming model. External image handles survive this load.
        let path = format!(
            "{}.gltf",
            ctx.path()
                .path()
                .to_string_lossy()
                .replace(['/', '\\'], "_")
        );
        let gltf = ctx
            .load_builder()
            .load_value_from_reader::<Gltf>(path, &mut source)
            .await
            .map_err(io::Error::other)?;
        let material = gltf
            .get_labeled("Material0")
            .and_then(|a| a.get::<GltfMaterial>())
            .ok_or_else(|| io::Error::other("Missing glTF material"))?;
        let mut base = standard_material_from_gltf_material(material);
        let mut extension = LfpStyleExtension::default();
        if doc.shader != "builtin:lfp" {
            extension.shader = Some(ctx.load(doc.shader));
        }
        extension.vertex_shader = doc.vertex_shader.map(|path| ctx.load(path));
        if let Some(params) = doc.parameters {
            base.alpha_mode = AlphaMode::Premultiplied;
            extension.parameters.set(&params, base.base_color);
        }
        Ok(LfpStyleMaterial { base, extension })
    }

    fn extensions(&self) -> &[&str] {
        &["dmat.json"]
    }
}
